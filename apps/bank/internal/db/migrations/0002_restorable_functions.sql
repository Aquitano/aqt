-- pg_restore runs with an empty search path. messages.participants is generated
-- by these functions, so a call without its schema stopped a restore at the
-- messages table. What the functions return is unchanged.
create or replace function bank_identity_keys(v text) returns text[]
    language sql immutable parallel safe strict
as $fn$
    select coalesce(array_agg(distinct k), '{}'::text[])
    from (select unnest(array[
              public.bank_identity_fold(v),
              public.bank_identity_fold(substring(v from '<([^<>]+)>')),
              public.bank_identity_fold(regexp_replace(v, '<[^<>]*>', '', 'g'))
          ]) as k) t
    where k is not null and k <> ''
$fn$;

create or replace function bank_identity_key(v text) returns text
    language sql immutable parallel safe strict
as $fn$
    select coalesce(nullif(public.bank_identity_fold(substring(v from '<([^<>]+)>')), ''),
                    public.bank_identity_fold(v))
$fn$;

create or replace function bank_participants(source text, sender text, recipients text[]) returns text[]
    language sql immutable parallel safe
as $fn$
    select coalesce(array_agg(distinct f), '{}'::text[])
    from unnest(array_prepend(sender, recipients)) p
    cross join lateral unnest(public.bank_identity_keys(p)) k
    cross join lateral unnest(array[k, source || chr(31) || k]) f
$fn$;
