/** Merge fresh provider windows and direct operator reports without overriding exhaustion. */
import {
  type Allowance,
  type CapacityReading,
  exhaustionEnd,
  inspectOperatorCapacity,
  type operatorCapacity,
  type OperatorCapacityState,
  type ProviderReading,
  readProviderCapacity,
} from "./operator_capacity.ts";
import type { Capacity } from "./quota.ts";
import type { DirectorOptions } from "./run.ts";

export interface ToolCapacityInspection extends CapacityReading {
  providerStatus: Capacity;
  operator: OperatorCapacityState;
}

export async function inspectToolCapacity(
  runId: string,
  allowance: Allowance,
  options: DirectorOptions = {},
  dependencies: {
    provider?: (allowance: Allowance) => Promise<ProviderReading>;
  } = {},
): Promise<ToolCapacityInspection> {
  const readProvider = dependencies.provider ?? ((name) => readProviderCapacity(name, options));
  const human = await inspectOperatorCapacity(runId, allowance, options);
  const provider = await readProvider(allowance);
  if (human.status === "exhausted" || provider.status === "exhausted") {
    return {
      status: "exhausted",
      providerStatus: provider.status,
      operator: human,
      ...exhaustionEnd(provider, human),
    };
  }
  if (human.invalid || !["available", "unknown"].includes(provider.status)) {
    return { status: "unknown", providerStatus: provider.status, operator: human };
  }
  // A cleanly expired report must not hide a fresh provider reading; without one, stay unknown.
  if (human.expired) {
    return {
      status: provider.status === "available" ? "available" : "unknown",
      providerStatus: provider.status,
      operator: human,
    };
  }
  return {
    status: human.status === "available" || provider.status === "available"
      ? "available"
      : "unknown",
    providerStatus: provider.status,
    operator: human,
  };
}

export async function toolCapacity(
  runId: string,
  allowance: Allowance,
  options: DirectorOptions = {},
  dependencies: {
    operator?: typeof operatorCapacity;
    provider?: (allowance: Allowance) => Promise<{ status: Capacity }>;
  } = {},
): Promise<Capacity> {
  if (dependencies.operator) {
    const readProvider = dependencies.provider ?? ((name) => readProviderCapacity(name, options));
    const human = await dependencies.operator(runId, allowance, options);
    const provider = await readProvider(allowance);
    if (human === "exhausted" || provider.status === "exhausted") return "exhausted";
    if (human === "unknown" || !["available", "unknown"].includes(provider.status)) {
      return "unknown";
    }
    return human === "available" || provider.status === "available" ? "available" : "unknown";
  }
  return (await inspectToolCapacity(runId, allowance, options, dependencies)).status;
}
