import type { PropValue } from "./validate";

export const GOAL_LIMITS = {
  maxGoals: 100,
  maxNameLength: 100,
  maxProps: 5,
} as const;

export type GoalKind = "event" | "route";

/** A named conversion rule. Property filters are exact scalar matches on the conversion event. */
export interface ConversionGoal {
  id: string;
  name: string;
  kind: GoalKind;
  eventName: string | null;
  route: string | null;
  props: Record<string, PropValue>;
  createdAt: string;
  updatedAt: string;
}

export interface ConversionGoalInput {
  name: string;
  kind: GoalKind;
  eventName: string | null;
  route: string | null;
  props: Record<string, PropValue>;
}
