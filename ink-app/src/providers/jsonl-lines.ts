import { StringDecoder } from "node:string_decoder";

export async function* readJsonlLines(input: AsyncIterable<Buffer>): AsyncGenerator<string> {
  const decoder = new StringDecoder("utf8");
  let pending = "";
  for await (const chunk of input) {
    const lines = decoder.write(chunk).split("\n");
    lines[0] = pending + lines[0];
    pending = lines.pop() as string;
    yield* lines.map(withoutCarriageReturn);
  }
  pending += decoder.end();
  if (pending) {
    yield withoutCarriageReturn(pending);
  }
}

function withoutCarriageReturn(line: string): string {
  return line.endsWith("\r") ? line.slice(0, -1) : line;
}
