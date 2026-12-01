-- Evaluate effective privileges, including inherited grants, for the combined login.
\set ON_ERROR_STOP on
select audit_runtime_is_safe(:'runtime_role') and
  has_table_privilege(:'runtime_role','alert_delivery','SELECT') and
  has_column_privilege(:'runtime_role','alert_delivery','channel','INSERT') and
  has_column_privilege(:'runtime_role','alert_delivery','status','UPDATE') and
  has_sequence_privilege(:'runtime_role','folder_id_seq','USAGE') and
  not has_table_privilege(:'runtime_role','scheduled_commit','TRUNCATE') and
  not has_table_privilege(:'runtime_role','emergency_commit','DELETE,TRUNCATE') and
  not exists (
    select from (values ('decisions',true),('revert_id',true),
      ('version',false),('request',false),('policy',false),('owed',false)) as cols(col,writable)
    where has_column_privilege(:'runtime_role','emergency_commit',col,'UPDATE') <> writable
  ) and
  not exists (
    select from (values ('applies',true),('checked_at',true),('finding_keys',false),('findings',false),
      ('reason',false),('granted_by',false),('granted_at',false)) as cols(col,writable)
    where has_column_privilege(:'runtime_role','precheck_waiver',col,'UPDATE') <> writable
  ) and
  not exists (
    select from (values ('approved_preview'),('scheduled_commit_notice')) as immutable(tbl)
    where has_any_column_privilege(:'runtime_role',tbl,'UPDATE') or has_table_privilege(:'runtime_role',tbl,'DELETE,TRUNCATE')
  ) and
  has_table_privilege(:'runtime_role', 'instance_recovery', 'SELECT') and
  not has_table_privilege(:'runtime_role', 'instance_recovery', 'DELETE') and
  not exists (
    select from unnest(array['checked_at','check_pending','since','reason','object_id','client_id',
      'identity_pending','observed_object_id','observed_client_id','pending_marker','handled_markers',
      'azure_version','version_floor','acknowledged_version']) as required(col)
    where not has_column_privilege(:'runtime_role','instance_recovery',col,'UPDATE')
  ) and not exists (
    select from (values ('scope_approval_level','level'),('change_set_submission','policy_review'),
      ('change_set_submission','handover'),
      ('change_set_approval','invalidated_at'),('nsgfw_instance','id'),
      ('recovery_handover_resource','verified_at'),('deployed_state','confirmed_at'),
      ('rule_expiry_notice','reason'),('recovery_difference_decision','confirmed'),
      ('terraform_overwrite','import_position')) as needed(tbl,col)
    where not has_column_privilege(:'runtime_role',tbl,col,'UPDATE')
  ) and not exists (
    select from (values ('recovery_handover','UPDATE'),('recovery_difference_snapshot','UPDATE'),
      ('recovery_difference_decision','INSERT'),('recovery_adopted_field','INSERT'),
      ('peer_write_confirmation','SELECT'),('member_barrier_peer_state','SELECT'),('folder_operation','SELECT'),('folder_operation','INSERT'),('folder_operation','DELETE'),
      ('closed_folder','SELECT'),('closed_folder','INSERT'),('closed_folder','DELETE'),
      ('precheck_waiver','SELECT'),('precheck_waiver','INSERT'),('precheck_waiver','DELETE'),
      ('approved_preview','SELECT'),('approved_preview','INSERT'),
      ('scheduled_commit_notice','SELECT'),('scheduled_commit_notice','INSERT'),
      ('scheduled_commit','SELECT'),('scheduled_commit','INSERT'),
      ('scheduled_commit','UPDATE'),('scheduled_commit','DELETE'),
      ('emergency_commit','SELECT'),('emergency_commit','INSERT'),
      ('drift_adoption','SELECT'),('drift_adoption','INSERT'),('drift_adoption','DELETE'),
      ('terraform_commit_confirmation','SELECT'),('terraform_commit_confirmation','INSERT'),
      ('terraform_recovery_pull','SELECT'),('terraform_recovery_pull','INSERT'),
      ('terraform_recovery_pull','UPDATE'),('terraform_recovery_pull','DELETE')) as needed(tbl,priv)
    where not has_table_privilege(:'runtime_role',tbl,priv)
  ) as hosting_grants_ok \gset
\if :hosting_grants_ok
\else
do $$ begin raise exception 'Combined runtime lacks required serving grants or has unsafe audit privileges'; end $$;
\endif
