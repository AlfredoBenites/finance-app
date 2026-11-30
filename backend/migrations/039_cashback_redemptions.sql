-- Record cashback already given to a profile without rewriting earnings or
-- moving bank/bucket money. Run on a DEVELOPMENT Supabase project for review.
-- Apply this migration before deploying the matching backend in production.
begin;

create table if not exists public.cashback_redemptions (
    id uuid primary key default gen_random_uuid(),
    owner_id uuid not null references auth.users(id) on delete cascade,
    profile_id uuid not null references public.profiles(id) on delete restrict,
    amount numeric(12, 2) not null check (amount > 0),
    redeemed_on date not null,
    notes text check (length(notes) <= 500),
    request_id uuid not null,
    created_at timestamptz not null default now(),
    unique (owner_id, request_id)
);
create index if not exists cashback_redemptions_profile_idx
    on public.cashback_redemptions(owner_id, profile_id, redeemed_on desc);

-- Like the other application tables, only the backend service role can access
-- these rows. The public frontend key cannot read or write redemption history.
alter table public.cashback_redemptions enable row level security;
revoke all on public.cashback_redemptions from public, anon, authenticated, service_role;
grant select, insert, delete on public.cashback_redemptions to service_role;

create or replace function public.check_cashback_redemption()
returns trigger language plpgsql set search_path = '' as $$
declare
    profile_owner uuid;
    earned numeric;
    redeemed numeric;
begin
    -- Serialize redemptions for this profile so two simultaneous requests
    -- cannot both spend the same available cashback.
    select p.owner_id into profile_owner from public.profiles p
        where p.id = new.profile_id for update;
    if profile_owner is distinct from new.owner_id then
        raise exception 'Profile not found' using errcode = '23503';
    end if;

    -- Match the existing profile summary: own earned cashback plus cashback
    -- other owned profiles redirect here. Pending cashback is not redeemable.
    select coalesce(sum(t.cashback_amount), 0) into earned
    from public.transactions t
    where t.owner_id = new.owner_id and t.is_paid_back = true
      and (t.profile_id = new.profile_id or t.profile_id in (
          select p.id from public.profiles p
          where p.owner_id = new.owner_id
            and p.cashback_to_profile_id = new.profile_id
      ));
    select coalesce(sum(r.amount), 0) into redeemed
    from public.cashback_redemptions r
    where r.owner_id = new.owner_id and r.profile_id = new.profile_id;
    if new.amount > earned - redeemed then
        raise exception 'Amount exceeds available cashback' using errcode = '23514';
    end if;
    return new;
end;
$$;
revoke all on function public.check_cashback_redemption() from public;
drop trigger if exists cashback_redemptions_check on public.cashback_redemptions;
create trigger cashback_redemptions_check before insert on public.cashback_redemptions
    for each row execute function public.check_cashback_redemption();

commit;
