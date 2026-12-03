do $$ begin
  if has_table_privilege('nsgfw_api','resource_drift','INSERT,UPDATE,DELETE')
    or not has_table_privilege('nsgfw_runtime','service_tag_catalog','INSERT')
    or not has_table_privilege('nsgfw_runtime','service_tag_catalog','UPDATE')
    or not has_table_privilege('nsgfw_runtime','service_tag_catalog','DELETE')
    or not has_column_privilege('nsgfw_api','alert_delivery','channel','INSERT')
    or has_any_column_privilege('nsgfw_runtime','alert_delivery','INSERT')
    or has_any_column_privilege('nsgfw_api','alert_delivery','UPDATE')
    or not has_column_privilege('nsgfw_runtime','alert_delivery','status','UPDATE')
    or not has_column_privilege('nsgfw_runtime','rule_expiry_notice','reason','UPDATE')
    or has_any_column_privilege('nsgfw_api','rule_expiry_notice','UPDATE')
    or has_table_privilege('nsgfw_api','drift_check','INSERT,UPDATE,DELETE')
    or has_table_privilege('nsgfw_api','terraform_contract_file','INSERT,UPDATE,DELETE')
    or has_table_privilege('nsgfw_api','terraform_contract_check','INSERT,UPDATE,DELETE')
    or has_any_column_privilege('nsgfw_api','terraform_overwrite','UPDATE')
    or not has_column_privilege('nsgfw_runtime','terraform_overwrite','consumed','UPDATE')
    or not has_column_privilege('nsgfw_runtime','terraform_overwrite','import_position','UPDATE')
    or not has_table_privilege('nsgfw_runtime','drift_adoption','SELECT')
    or not has_table_privilege('nsgfw_runtime','drift_adoption','DELETE')
    or not has_table_privilege('nsgfw_api','drift_adoption','SELECT')
    or not has_table_privilege('nsgfw_api','drift_adoption','INSERT')
    or not has_table_privilege('nsgfw_api','drift_adoption','DELETE')
    or not has_table_privilege('nsgfw_runtime','terraform_commit_confirmation','SELECT')
    or not has_table_privilege('nsgfw_runtime','terraform_commit_confirmation','INSERT')
    or not has_table_privilege('nsgfw_api','terraform_commit_confirmation','INSERT')
    or not has_column_privilege('nsgfw_api','recovery_difference_decision','confirmed','UPDATE')
    or not has_table_privilege('nsgfw_runtime','terraform_recovery_pull','SELECT')
    or not has_table_privilege('nsgfw_runtime','terraform_recovery_pull','INSERT')
    or not has_table_privilege('nsgfw_runtime','terraform_recovery_pull','UPDATE')
    or not has_table_privilege('nsgfw_runtime','terraform_recovery_pull','DELETE')
    or not has_table_privilege('nsgfw_api','terraform_recovery_pull','SELECT')
    or has_table_privilege('nsgfw_api','terraform_recovery_pull','INSERT,UPDATE,DELETE')
    -- Confirm only flips a recorded decision; adoptions and Commit confirmations are never rewritten.
    or exists (
      select from pg_attribute col where col.attrelid='recovery_difference_decision'::regclass
        and col.attnum>0 and not col.attisdropped
        and has_column_privilege('nsgfw_api',col.attrelid,col.attname,'UPDATE') <> (col.attname='confirmed')
    )
    or exists (
      select from (values ('nsgfw_api'),('nsgfw_runtime')) as roles(login)
        cross join (values ('drift_adoption'),('terraform_commit_confirmation')) as kept(tbl)
      where has_any_column_privilege(login,tbl,'UPDATE') or has_table_privilege(login,tbl,'TRUNCATE')
    )
    or has_column_privilege('nsgfw_api','arm_deployment','status','UPDATE')
    or has_column_privilege('nsgfw_api','arm_deployment','status','INSERT')
    or has_column_privilege('nsgfw_api','deployed_state','arm_state','INSERT')
    or has_column_privilege('nsgfw_api','deployed_state','confirmed_at','UPDATE')
    or not has_column_privilege('nsgfw_runtime','deployed_state','confirmed_at','UPDATE')
    or not has_table_privilege('nsgfw_api','peer_write_confirmation','SELECT')
    or not has_table_privilege('nsgfw_runtime','peer_write_confirmation','SELECT')
    or not has_table_privilege('nsgfw_api','member_barrier_peer_state','SELECT')
    or not has_table_privilege('nsgfw_runtime','member_barrier_peer_state','SELECT')
    or not has_column_privilege('nsgfw_api','change_set_submission','handover','UPDATE')
    or not has_column_privilege('nsgfw_runtime','change_set_submission','handover','UPDATE')
    or exists (
      select from (values ('nsgfw_api'),('nsgfw_runtime')) as roles(login)
      where (login='nsgfw_api' and not has_table_privilege(login,'change_set_coeditor','INSERT'))
        or not has_sequence_privilege(login,'folder_id_seq','USAGE')
        or not has_table_privilege(login,'rule_base_generation','SELECT')
        or has_table_privilege(login,'rule_base_generation','INSERT,UPDATE,DELETE,TRUNCATE')
        or exists (
          select from (values ('approved_preview','INSERT'),('scheduled_commit','INSERT'),('scheduled_commit','UPDATE')) as editor(tbl,priv)
          where has_table_privilege(login,tbl,priv) <> has_table_privilege(login,'change_set_coeditor','INSERT')
        )
        or exists (
          select from pg_attribute col where col.attrelid='scheduled_commit'::regclass and col.attnum>0 and not col.attisdropped
            and has_column_privilege(login,col.attrelid,col.attname,'UPDATE') <>
              (has_table_privilege(login,'change_set_coeditor','INSERT') or col.attname in ('id','description','ticket'))
        )
        or has_table_privilege(login,'scheduled_commit','TRUNCATE')
        or has_table_privilege(login,'emergency_commit','DELETE,TRUNCATE')
        or exists (
          select from (values ('decisions',true),('revert_id',true),
            ('version',false),('request',false),('policy',false),('owed',false)) as cols(col,writable)
          where has_column_privilege(login,'emergency_commit',col,'UPDATE') <> writable
        )
        or exists (
          select from (values ('applies',true),('checked_at',true),('finding_keys',false),('findings',false),
            ('reason',false),('granted_by',false),('granted_at',false)) as cols(col,writable)
          where has_column_privilege(login,'precheck_waiver',col,'UPDATE') <> writable
        )
        -- Only the API grants and withdraws a Pre-check waiver.
        or exists (
          select from (values ('INSERT'),('DELETE'),('TRUNCATE')) as waiver(priv)
          where has_table_privilege(login,'precheck_waiver',priv) <> (login='nsgfw_api' and priv<>'TRUNCATE')
        )
        or exists (
          select from (values ('approved_preview'),('scheduled_commit_notice')) as immutable(tbl)
          where has_any_column_privilege(login,tbl,'UPDATE') or has_table_privilege(login,tbl,'DELETE,TRUNCATE')
        )
        or exists (
          select from (values ('folder_operation','SELECT'),('folder_operation','INSERT'),('folder_operation','DELETE'),
            ('closed_folder','SELECT'),('closed_folder','INSERT'),('closed_folder','DELETE'),
            ('precheck_waiver','SELECT'),
            ('approved_preview','SELECT'),
            ('scheduled_commit_notice','SELECT'),('scheduled_commit_notice','INSERT'),
            ('scheduled_commit','SELECT'),('scheduled_commit','DELETE'),
            ('emergency_commit','SELECT'),('emergency_commit','INSERT')) as needed(tbl,priv)
          where not has_table_privilege(login,tbl,priv)
        )
    )
    or has_column_privilege('nsgfw_api','arm_resource_write','operation','SELECT')
    or has_column_privilege('nsgfw_api','arm_resource_write','target','SELECT')
    or has_table_privilege('nsgfw_api','arm_deployment_retry','DELETE')
    or has_table_privilege('nsgfw_api','arm_environment_lease','UPDATE')
    or has_table_privilege('nsgfw_api','zone_import_snapshot','UPDATE,DELETE')
    or has_table_privilege('nsgfw_runtime','zone_import_snapshot','UPDATE,DELETE')
    or not has_table_privilege('nsgfw_api','zone_import_snapshot','INSERT')
    or has_table_privilege('nsgfw_api','arm_resource_write','UPDATE')
    or not has_column_privilege('nsgfw_runtime','arm_resource_write','confirmed_at','UPDATE')
    then raise exception 'ARM Deployment role boundary failed'; end if;
end $$;
