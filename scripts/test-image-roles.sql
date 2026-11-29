-- A combined Instance supplies its existing mapped login as combined_role.
\if :{?combined_role}
\set api_role :combined_role
\set worker_role :combined_role
\else
\set api_role nsgfw_api
\set worker_role nsgfw_runtime
create role nsgfw_runtime login;
create role nsgfw_api login;
\endif
\ir grant-serving-roles.sql
\if :{?combined_role}
grant insert, update, delete on service_tag_catalog to :"worker_role";
\else
\ir verify-split-roles.sql
\endif
