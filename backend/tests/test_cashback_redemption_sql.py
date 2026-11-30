"""Exercise migration 039 in a disposable real PostgreSQL instance.

Optional dependencies: pip install -r requirements-integration.txt.
This never connects to Supabase or an environment-provided database URL.
"""
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from threading import Event
from time import monotonic, sleep
from uuid import uuid4

import pytest

pgserver = pytest.importorskip("pgserver")
psycopg = pytest.importorskip("psycopg")


@pytest.fixture(scope="module")
def postgres(tmp_path_factory):
    server = pgserver.get_server(tmp_path_factory.mktemp("cashback-postgres"), cleanup_mode="delete")
    uri = server.get_uri()
    with psycopg.connect(uri, autocommit=True) as conn:
        conn.execute("""
            create role anon; create role authenticated;
            create role service_role bypassrls;
            alter default privileges in schema public grant all on tables to service_role;
            create schema auth;
            create table auth.users(id uuid primary key);
            create table public.profiles(id uuid primary key, owner_id uuid not null,
                cashback_to_profile_id uuid);
            create table public.transactions(id uuid primary key default gen_random_uuid(),
                owner_id uuid not null, profile_id uuid not null, is_paid_back boolean not null,
                cashback_amount numeric(12,2));
            grant usage on schema public to anon, authenticated, service_role;
            grant select, update on public.profiles to service_role;
            grant select on public.transactions to service_role;
        """)
        migration = Path(__file__).resolve().parents[1] / "migrations/039_cashback_redemptions.sql"
        conn.execute(migration.read_text())
    yield uri
    server.cleanup()


@pytest.fixture
def balances(postgres):
    owner, foreign, pid, other = [uuid4() for _ in range(4)]
    with psycopg.connect(postgres, autocommit=True) as conn:
        conn.execute("truncate public.cashback_redemptions, public.transactions, public.profiles, auth.users cascade")
        conn.execute("insert into auth.users values (%s), (%s)", (owner, foreign))
        conn.execute("insert into profiles(id, owner_id) values (%s,%s), (%s,%s)", (pid, owner, other, foreign))
        conn.execute("insert into transactions(owner_id, profile_id, is_paid_back, cashback_amount) values (%s,%s,true,500.00), (%s,%s,false,500)", (owner, pid, owner, pid))
    return owner, foreign, pid, other


def insert(conn, owner, profile, amount, key=None):
    return conn.execute("""insert into public.cashback_redemptions(owner_id, profile_id, amount, redeemed_on, request_id)
                           values (%s,%s,%s,'2026-11-30',%s) returning id""", (owner, profile, amount, key or uuid4())).fetchone()[0]


def test_sql_rejects_cross_owner_and_over_redemption(postgres, balances):
    owner, foreign, pid, other = balances
    with psycopg.connect(postgres, autocommit=True) as conn:
        with pytest.raises(psycopg.errors.ForeignKeyViolation):
            insert(conn, foreign, pid, 1)
        with pytest.raises(psycopg.errors.CheckViolation):
            insert(conn, owner, pid, "500.01")
        insert(conn, owner, pid, "500.00")
        with pytest.raises(psycopg.errors.CheckViolation):
            insert(conn, owner, pid, ".01")


def test_sql_serializes_simultaneous_redemptions(postgres, balances):
    owner, _, pid, _ = balances
    first = psycopg.connect(postgres)
    try:
        insert(first, owner, pid, 500)
        started = Event()

        def second():
            with psycopg.connect(postgres, autocommit=True, application_name="cashback-concurrent-test") as conn:
                conn.execute("set lock_timeout = '5s'")
                started.set()
                try:
                    insert(conn, owner, pid, 500)
                    return "inserted"
                except psycopg.errors.CheckViolation:
                    return "insufficient"

        with ThreadPoolExecutor(max_workers=1) as pool:
            waiting = pool.submit(second)
            assert started.wait(timeout=5)
            locked = False
            try:
                with psycopg.connect(postgres, autocommit=True) as observer:
                    deadline = monotonic() + 2
                    while monotonic() < deadline:
                        row = observer.execute("select wait_event_type from pg_stat_activity where application_name='cashback-concurrent-test'").fetchone()
                        if row and row[0] == "Lock":
                            locked = True
                            break
                        sleep(0.02)
                assert locked, "The second redemption must wait for the first profile lock"
            finally:
                first.commit()
            assert waiting.result(timeout=10) == "insufficient"
        with psycopg.connect(postgres) as conn:
            assert conn.execute("select sum(amount) from cashback_redemptions").fetchone()[0] == 500
    finally:
        first.close()


@pytest.mark.parametrize("role", ["anon", "authenticated"])
def test_sql_public_roles_cannot_access_history(postgres, balances, role):
    owner, _, pid, _ = balances
    with psycopg.connect(postgres, autocommit=True) as conn:
        insert(conn, owner, pid, 1)
        conn.execute(f"set role {role}")
        with pytest.raises(psycopg.errors.InsufficientPrivilege):
            conn.execute("select * from cashback_redemptions")
        with pytest.raises(psycopg.errors.InsufficientPrivilege):
            insert(conn, owner, pid, 1)


def test_sql_service_role_can_record_and_undo_but_not_edit(postgres, balances):
    owner, _, pid, _ = balances
    with psycopg.connect(postgres, autocommit=True) as conn:
        conn.execute("set role service_role")
        rid = insert(conn, owner, pid, 100)
        with pytest.raises(psycopg.errors.InsufficientPrivilege):
            conn.execute("update cashback_redemptions set amount=200 where id=%s", (rid,))
        conn.execute("delete from cashback_redemptions where id=%s", (rid,))
        assert conn.execute("select count(*) from cashback_redemptions").fetchone()[0] == 0


def test_sql_matches_profile_cashback_redirects_and_keeps_retry_keys_unique(postgres, balances):
    owner, foreign, pid, other = balances
    with psycopg.connect(postgres, autocommit=True) as conn:
        source = uuid4()
        conn.execute("insert into profiles(id,owner_id,cashback_to_profile_id) values (%s,%s,%s)", (source, owner, pid))
        conn.execute("insert into transactions(owner_id,profile_id,is_paid_back,cashback_amount) values (%s,%s,true,3),(%s,%s,true,900)", (owner, source, foreign, pid))
        key = uuid4()
        insert(conn, owner, pid, 1, key)
        with pytest.raises(psycopg.errors.UniqueViolation):
            insert(conn, owner, pid, 1, key)
        insert(conn, owner, pid, "502.00")
        with pytest.raises(psycopg.errors.CheckViolation):
            insert(conn, owner, pid, ".01")
