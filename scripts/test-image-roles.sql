-- A combined Instance supplies its existing mapped login as combined_role.
\if :{?combined_role}
\set api_role :combined_role
\set worker_role :combined_role
\else
\set api_role nsgfw_api
\set worker_role nsgfw_runtime
create role nsgfw_runtime login;
create role nsgfw_api login;
\if :{?dedicated_publisher}
\else
\set dedicated_publisher false
\endif
\if :dedicated_publisher
-- The shared grants below derive publisher access without co-editor invitations.
\else
grant insert,delete on change_set_coeditor to :"worker_role";
\endif
\endif
\ir grant-serving-roles.sql
\if :{?combined_role}
grant insert, update, delete on service_tag_catalog to :"worker_role";
\else
select not exists (
  select from (values ('INSERT'),('DELETE')) as invitation(priv)
  where has_table_privilege(:'worker_role','change_set_coeditor',priv) = :'dedicated_publisher'::boolean
) as worker_invites_ok \gset
\if :worker_invites_ok
\else
do $$ begin raise exception 'Worker co-editor grants differ from the requested publisher configuration'; end $$;
\endif
\ir verify-split-roles.sql
\endif
