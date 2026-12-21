import { PromQLError } from "./errors.js";

// Function registry filled in by the function-library stage. Each entry:
// { args: ["vector"|"matrix"|"scalar"|"string", ...], variadic?, fn(ctx, node, values) }
export const FUNCTIONS = {};

export function callFunction(ctx, node, evaluate) {
  const def = FUNCTIONS[node.name];
  if (!def) throw new PromQLError(`unknown function "${node.name}"`, node.pos);
  return def.fn(ctx, node, evaluate);
}
