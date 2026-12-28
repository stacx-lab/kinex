export function formatJSON(value: unknown, compact = false): string {
  const serialized = JSON.stringify(value)
  if (serialized === undefined) return "null"
  if (compact) return serialized
  const render = (node: unknown, depth: number): string => {
    if (!node || typeof node !== "object" || depth >= 2) return JSON.stringify(node)
    const array = Array.isArray(node)
    const entries = Object.entries(node)
    if (!entries.length) return array ? "[]" : "{}"
    const indent = "  ".repeat(depth)
    const lines = entries.map(([key, child]) => `${indent}  ${array ? "" : `${JSON.stringify(key)}: `}${render(child, depth + 1)}`)
    return `${array ? "[" : "{"}\n${lines.join(",\n")}\n${indent}${array ? "]" : "}"}`
  }
  // Normalize undefined properties, toJSON and array holes using JSON semantics.
  return render(JSON.parse(serialized), 0)
}
