create role nsgfw_runtime login;
create role nsgfw_api login;
grant select,update(checked_at,check_pending,since,reason,object_id,client_id,identity_pending,observed_object_id,observed_client_id,pending_marker,handled_markers,azure_version,version_floor,acknowledged_version) on instance_recovery to nsgfw_runtime,nsgfw_api;
grant select on kysely_migration to nsgfw_runtime, nsgfw_api;
grant select, insert, update, delete on environment, environment_member, permission_check to nsgfw_runtime;
grant select, insert, update on azure_read_budget to nsgfw_runtime, nsgfw_api;
grant select, insert, update on environment_rule_hits to nsgfw_runtime;
grant select on environment_rule_hits to nsgfw_api;
grant select, insert, update, delete on zone_flow_cache to nsgfw_runtime, nsgfw_api;
grant select, insert, update on network_observation to nsgfw_runtime;
grant select, update(complete, next_read_at) on network_observation to nsgfw_api;
grant select, insert, update, delete on preview_request to nsgfw_runtime, nsgfw_api;
grant select, insert on change_set_preview to nsgfw_runtime, nsgfw_api;
grant select, insert, delete on internal_space_operation to nsgfw_runtime, nsgfw_api;
grant select on peer_write_confirmation, deployed_state, version_translation, rule_base_value, rule_operation, object_operation,
  change_set, current_change_set to nsgfw_runtime, nsgfw_api;
grant select on service_tag_catalog to nsgfw_api,nsgfw_runtime;
grant select on environment, environment_member, permission_check to nsgfw_api;
grant insert on environment to nsgfw_api;
grant update(inventory,checked_at,next_check_at) on environment to nsgfw_api;
grant insert,delete on environment_member,permission_check to nsgfw_api;
grant update(nsg_pattern,resource_group_pattern,drift_poll_minutes,flush_connection,automatic_overwrite,hits_window_days,revision) on environment to nsgfw_api;
grant select,insert,update on instance_settings to nsgfw_runtime,nsgfw_api;
grant select on instance_approval_event to nsgfw_runtime,nsgfw_api;
grant select, insert, update(language, theme, setup_hidden) on user_preferences to nsgfw_runtime, nsgfw_api;
grant select, insert, delete on auth_session, login_attempt to nsgfw_runtime, nsgfw_api;
grant update(idle_until,group_ids,group_checked_at) on auth_session to nsgfw_runtime, nsgfw_api;
grant select on service_tag_catalog to nsgfw_runtime, nsgfw_api;
grant insert on change_set, current_change_set to nsgfw_runtime, nsgfw_api;
grant select,insert,delete,update(level) on scope_approval_level to nsgfw_runtime,nsgfw_api;
grant select,insert,delete,update(revision,submitted_by,submitted_at,policy_pending,policy_review,handover) on change_set_submission to nsgfw_runtime,nsgfw_api;
grant select,insert,update(invalidated_at) on change_set_approval to nsgfw_runtime,nsgfw_api;
grant select,insert on approved_preview to nsgfw_runtime,nsgfw_api;
grant select,insert,update,delete on scheduled_commit to nsgfw_runtime,nsgfw_api;
grant select,insert on scheduled_commit_notice to nsgfw_runtime,nsgfw_api;
grant usage on sequence folder_id_seq to nsgfw_runtime,nsgfw_api;
grant select,insert on folder_operation to nsgfw_runtime,nsgfw_api;
grant select,insert,delete on closed_folder to nsgfw_runtime,nsgfw_api;
grant select,insert,delete on change_set_coeditor to nsgfw_runtime,nsgfw_api;
grant update(description,ticket) on change_set to nsgfw_runtime,nsgfw_api;
grant update(discarded) on change_set to nsgfw_runtime, nsgfw_api;
grant select, insert on zone_import_snapshot, zone_operation, zone_pin_revision to nsgfw_runtime, nsgfw_api;
grant insert(environment_id,kind,resource_id,value) on deployed_state to nsgfw_api;
grant insert on deployed_state to nsgfw_runtime;
grant select, insert(environment_id,version) on arm_deployment to nsgfw_api, nsgfw_runtime;
grant select, insert, update on arm_write_budget to nsgfw_runtime;
grant update on arm_deployment to nsgfw_runtime;
grant select, insert, update on arm_resource_write to nsgfw_runtime;
grant select(environment_id,version,id,position,resource_id,kind,status,error,last_error,attempts,confirmed_at,dependencies,scopes,succeeded_at,due_at,retry_started_at,legacy_settle) on arm_resource_write to nsgfw_api;
grant select, insert, update on arm_environment_lease to nsgfw_runtime;
grant select, insert, delete on arm_deployment_retry to nsgfw_runtime;
grant select, insert on arm_deployment_retry to nsgfw_api;
grant select on nsgfw_instance to nsgfw_runtime;
grant select(id) on nsgfw_instance to nsgfw_api;
grant update, delete on deployed_state to nsgfw_runtime;
do $$ begin
  if has_table_privilege('nsgfw_api','resource_drift','INSERT,UPDATE,DELETE')
    or has_table_privilege('nsgfw_api','drift_check','INSERT,UPDATE,DELETE')
    or has_column_privilege('nsgfw_api','arm_deployment','status','UPDATE')
    or has_column_privilege('nsgfw_api','arm_deployment','status','INSERT')
    or has_column_privilege('nsgfw_api','deployed_state','arm_state','INSERT')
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
grant select on access_scope to nsgfw_runtime, nsgfw_api;
grant select, insert, update, delete on scope_assignment to nsgfw_runtime, nsgfw_api;
grant select, insert, update(generation) on scope_assignment_generation to nsgfw_runtime, nsgfw_api;
grant select, insert, update on rebase_conflict to nsgfw_runtime, nsgfw_api;
grant select, insert on superseded_operation to nsgfw_runtime, nsgfw_api;
grant insert, delete on rule_operation, object_operation to nsgfw_runtime, nsgfw_api;
grant delete on zone_operation, zone_pin_revision to nsgfw_runtime, nsgfw_api;
grant update(base_version,revision,rebase_positions) on change_set to nsgfw_runtime, nsgfw_api;
grant update(set_id,token) on current_change_set to nsgfw_runtime, nsgfw_api;
grant select on legacy_version_translation, version_fact, version_commit, rule_base_version,
  instance_commit_policy to nsgfw_runtime, nsgfw_api;
grant insert on version_commit, rule_base_version, version_fact, rule_base_value,
  instance_approval_event to nsgfw_api, nsgfw_runtime;
grant update (end_version) on version_fact, rule_base_value to nsgfw_api, nsgfw_runtime;
grant update (approval_level) on instance_commit_policy to nsgfw_api, nsgfw_runtime;
grant select, insert on rule_expiry_action, rule_expiry_notice to nsgfw_runtime;
grant select, insert, update on admin_tool_paths to nsgfw_runtime, nsgfw_api;
grant select on rule_expiry_action, rule_expiry_notice to nsgfw_api;
grant insert on user_preferences, change_set, rule_operation to nsgfw_runtime;
grant update(owner_id, base_version, revision) on change_set to nsgfw_runtime, nsgfw_api;
grant insert(tenant_id, owner_id, set_id), update(set_id, token) on current_change_set to nsgfw_runtime, nsgfw_api;

grant select on recovery_handover to nsgfw_runtime,nsgfw_api;
grant insert,update on recovery_handover to nsgfw_api;
grant update(id) on nsgfw_instance to nsgfw_api;
grant select,insert on recovery_difference_decision to nsgfw_api;
grant select,insert,update(verified_at) on recovery_handover_resource to nsgfw_api;
grant select,insert,update on recovery_difference_snapshot to nsgfw_api;
grant select,insert on recovery_adopted_field to nsgfw_api;
grant select,insert,update(decisions,revert_id) on emergency_commit to nsgfw_api,nsgfw_runtime;

-- Carry existing column-level serving grants to migration 038.
select grant_retranslation_runtime();
