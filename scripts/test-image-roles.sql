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
grant select on kysely_migration to :"worker_role", :"api_role";
grant select, insert, update, delete on environment, environment_member, permission_check to :"worker_role";
grant select, insert, update on azure_read_budget to :"worker_role", :"api_role";
grant select, insert, update on environment_rule_hits to :"worker_role";
grant select on environment_rule_hits to :"api_role";
grant select, insert, update, delete on zone_flow_cache to :"worker_role", :"api_role";
grant select, insert, update on network_observation to :"worker_role";
grant select, update(complete, next_read_at) on network_observation to :"api_role";
grant select, insert, update, delete on preview_request to :"worker_role", :"api_role";
grant select, insert on change_set_preview to :"worker_role", :"api_role";
grant select, insert, delete on internal_space_operation to :"worker_role", :"api_role";
grant select on deployed_state, version_translation, rule_base_value, rule_operation, object_operation,
  change_set, current_change_set to :"worker_role", :"api_role";
grant select on service_tag_catalog to :"api_role",:"worker_role";
grant select on environment, environment_member, permission_check to :"api_role";
grant insert on environment to :"api_role";
grant update(inventory,checked_at,next_check_at) on environment to :"api_role";
grant insert,delete on environment_member,permission_check to :"api_role";
grant update(nsg_pattern,resource_group_pattern,drift_poll_minutes,flush_connection,automatic_overwrite,hits_window_days,revision) on environment to :"api_role";
grant select,insert,update on instance_settings to :"worker_role",:"api_role";
grant select on instance_approval_event to :"worker_role",:"api_role";
grant select, insert, update(language, theme, setup_hidden) on user_preferences to :"worker_role", :"api_role";
grant select, insert, delete on auth_session, login_attempt to :"worker_role", :"api_role";
grant update(idle_until,group_ids,group_checked_at) on auth_session to :"worker_role", :"api_role";
grant select on service_tag_catalog to :"worker_role", :"api_role";
grant insert on change_set, current_change_set to :"worker_role", :"api_role";
grant select,insert,delete on change_set_coeditor to :"worker_role",:"api_role";
grant update(description,ticket) on change_set to :"worker_role",:"api_role";
grant update(discarded) on change_set to :"worker_role", :"api_role";
grant select, insert on zone_import_snapshot, zone_operation, zone_pin_revision to :"worker_role", :"api_role";
grant insert(environment_id,kind,resource_id,value) on deployed_state to :"api_role";
grant insert on deployed_state to :"worker_role";
grant select, insert(environment_id,version) on arm_deployment to :"api_role", :"worker_role";
grant select, insert, update on arm_write_budget to :"worker_role";
grant update on arm_deployment to :"worker_role";
grant select, insert, update on arm_resource_write to :"worker_role";
grant select(environment_id,version,id,position,resource_id,kind,status,error,last_error,attempts,confirmed_at,dependencies,scopes,succeeded_at,due_at,retry_started_at,legacy_settle) on arm_resource_write to :"api_role";
grant select, insert, update on arm_environment_lease to :"worker_role";
grant select, insert, delete on arm_deployment_retry to :"worker_role";
grant select, insert on arm_deployment_retry to :"api_role";
grant select on nsgfw_instance to :"worker_role";
grant select(id) on nsgfw_instance to :"api_role";
grant update, delete on deployed_state to :"worker_role";
\if :{?combined_role}
grant insert, update, delete on service_tag_catalog to :"worker_role";
\else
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
\endif
grant select on access_scope to :"worker_role", :"api_role";
grant select, insert, update, delete on scope_assignment to :"worker_role", :"api_role";
grant select, insert, update(generation) on scope_assignment_generation to :"worker_role", :"api_role";
grant select, insert, update on rebase_conflict to :"worker_role", :"api_role";
grant select, insert on superseded_operation to :"worker_role", :"api_role";
grant insert, delete on rule_operation, object_operation to :"worker_role", :"api_role";
grant delete on zone_operation, zone_pin_revision to :"worker_role", :"api_role";
grant update(base_version,revision,rebase_positions) on change_set to :"worker_role", :"api_role";
grant update(set_id,token) on current_change_set to :"worker_role", :"api_role";
grant select on legacy_version_translation, version_fact, version_commit, rule_base_version,
  instance_commit_policy to :"worker_role", :"api_role";
grant insert on version_commit, rule_base_version, version_fact, rule_base_value,
  instance_approval_event to :"api_role", :"worker_role";
grant update (end_version) on version_fact, rule_base_value to :"api_role", :"worker_role";
grant update (approval_level) on instance_commit_policy to :"api_role", :"worker_role";
grant select, insert on rule_expiry_action, rule_expiry_notice to :"worker_role";
grant select, insert, update on admin_tool_paths to :"worker_role", :"api_role";
grant select on rule_expiry_action, rule_expiry_notice to :"api_role";
grant insert on user_preferences, change_set, rule_operation to :"worker_role";
grant update(owner_id, base_version, revision) on change_set to :"worker_role", :"api_role";
grant insert(tenant_id, owner_id, set_id), update(set_id, token) on current_change_set to :"worker_role", :"api_role";
grant select,update(checked_at,check_pending,since,reason,object_id,client_id,identity_pending,observed_object_id,observed_client_id,pending_marker,handled_markers,azure_version,version_floor,acknowledged_version) on instance_recovery to :"worker_role",:"api_role";
grant select,insert,delete,update(level) on scope_approval_level to :"worker_role",:"api_role";
grant select,insert,delete,update(revision,submitted_by,submitted_at,policy_pending,policy_review) on change_set_submission to :"worker_role",:"api_role";
grant select,insert,update(invalidated_at) on change_set_approval to :"worker_role",:"api_role";
grant select on recovery_handover to :"worker_role",:"api_role";
grant insert,update on recovery_handover to :"api_role";
grant update(id) on nsgfw_instance to :"api_role";
grant select,insert on recovery_difference_decision to :"api_role";
grant select,insert,update(verified_at) on recovery_handover_resource to :"api_role";
grant select,insert,update on recovery_difference_snapshot to :"api_role";
grant select,insert on recovery_adopted_field to :"api_role";
