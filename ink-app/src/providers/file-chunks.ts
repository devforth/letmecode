import fs from "node:fs";

const READ_ATTEMPT_CHUNK_SIZES = [64 * 1024, 16 * 1024, 4 * 1024];

export async function* readFileChunks(
  filePath: string,
  [chunkSize, ...smallerChunkSizes] = READ_ATTEMPT_CHUNK_SIZES,
  start = 0
): AsyncGenerator<Buffer> {
  let position = start;
  try {
    for await (const chunk of fs.createReadStream(filePath, { start, highWaterMark: chunkSize })) {
      position += chunk.length;
      yield chunk;
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOMEM" || smallerChunkSizes.length === 0) {
      throw error;
    }
    yield* readFileChunks(filePath, smallerChunkSizes, position);
  }
}
