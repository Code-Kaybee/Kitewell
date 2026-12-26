/** Render a decoded Soroban argument for the Lab. Kept dependency-free so the
 * heavy envelope decoder can be loaded on demand (#833). */
export function formatArgumentValue(argument) {
  if (!argument) return "—";
  if (argument.hex) return argument.hex;
  if (argument.value === null || argument.value === undefined) return "void";
  if (typeof argument.value === "string") return argument.value;
  return JSON.stringify(argument.value);
}
