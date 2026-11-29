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
