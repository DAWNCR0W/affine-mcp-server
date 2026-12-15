// An uncaught JSON SyntaxError can print the entire input line. Only the
// byte count is useful when checking large synthetic CLI responses.
export function parsePipedJson(command, stdout) {
  try {
    return JSON.parse(stdout);
  } catch {
    throw new Error(`${command} returned incomplete or invalid JSON (${Buffer.byteLength(stdout)} bytes)`);
  }
}
