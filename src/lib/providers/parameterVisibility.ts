import type { ModelParameter } from "./types";

/**
 * Whether a parameter applies given the current values: true without a
 * `visibleWhen`, otherwise when the controlling parameter (its value, or its
 * schema default while unset) is one of the listed values.
 */
export function isParameterVisible(
  param: ModelParameter,
  values: Record<string, unknown>,
  schema: readonly ModelParameter[],
): boolean {
  const rule = param.visibleWhen;
  if (!rule) return true;
  const controller = schema.find(candidate => candidate.name === rule.param);
  const current = values[rule.param] ?? controller?.default;
  return rule.in.includes(current);
}

/** The schema parameters that apply to `values`. */
export function visibleParameters(schema: readonly ModelParameter[], values: Record<string, unknown>): ModelParameter[] {
  return schema.filter(param => isParameterVisible(param, values, schema));
}
