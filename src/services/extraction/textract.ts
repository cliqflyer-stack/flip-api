import { type Block, DetectDocumentTextCommand, TextractClient } from '@aws-sdk/client-textract';
import { ExtractionError } from './errors.js';
import type { Box, OcrLine, OcrWord } from './types.js';

const REQUEST_TIMEOUT_MS = 30_000;

let client: TextractClient | undefined;
const textract = () =>
  (client ??= new TextractClient({
    region: process.env.TEXTRACT_REGION || process.env.AWS_REGION || 'us-east-1',
    maxAttempts: 4,
    retryMode: 'adaptive',
  }));

const toBox = (block: Block): Box => {
  const b = block.Geometry?.BoundingBox;
  return { x: b?.Left ?? 0, y: b?.Top ?? 0, width: b?.Width ?? 0, height: b?.Height ?? 0 };
};

const toWord = (block: Block): OcrWord => ({
  text: block.Text ?? '',
  confidence: (block.Confidence ?? 0) / 100,
  box: toBox(block),
});

export function linesFromBlocks(blocks: Block[]): OcrLine[] {
  const byId = new Map(blocks.map((b) => [b.Id, b]));
  return blocks
    .filter((b) => b.BlockType === 'LINE' && b.Text)
    .map((line) => ({
      ...toWord(line),
      words: (line.Relationships ?? [])
        .filter((r) => r.Type === 'CHILD')
        .flatMap((r) => r.Ids ?? [])
        .map((id) => byId.get(id))
        .filter((b): b is Block => b?.BlockType === 'WORD')
        .map(toWord),
    }));
}

const RETRYABLE = new Set([
  'ThrottlingException',
  'ProvisionedThroughputExceededException',
  'LimitExceededException',
  'InternalServerError',
  'TimeoutError',
  'AbortError',
]);
const NOT_CONFIGURED = new Set([
  'AccessDeniedException',
  'UnrecognizedClientException',
  'CredentialsProviderError',
  'InvalidSignatureException',
  'ExpiredTokenException',
]);
const BAD_INPUT = new Set([
  'InvalidParameterException',
  'UnsupportedDocumentException',
  'BadDocumentException',
  'DocumentTooLargeException',
]);

export function classifyOcrError(err: unknown): ExtractionError {
  const e = err as { name?: string; code?: string; $retryable?: unknown };
  const name = e?.name ?? '';
  if (name === 'SubscriptionRequiredException') {
    return new ExtractionError('OCR_NOT_SUBSCRIBED', 'This AWS account does not have access to Textract. Accounts on the AWS Free plan may need to upgrade to a paid plan.');
  }
  if (NOT_CONFIGURED.has(name)) {
    return new ExtractionError('OCR_NOT_CONFIGURED', `AWS Textract refused the request (${name}). Check the server's AWS credentials and permissions.`);
  }
  if (BAD_INPUT.has(name)) {
    return new ExtractionError('INVALID_IMAGE', `AWS Textract could not read the image (${name})`);
  }
  const retryable = RETRYABLE.has(name) || Boolean(e?.$retryable) || /^E(CONN|TIMEDOUT|AI_AGAIN|NOTFOUND)/.test(e?.code ?? '');
  return new ExtractionError('OCR_FAILED', `AWS Textract request failed (${name || 'unknown error'})`, { retryable });
}

/** Reads the text of one image. Each call is one billed Textract page. */
export async function detectText(image: Buffer): Promise<OcrLine[]> {
  try {
    const res = await textract().send(new DetectDocumentTextCommand({ Document: { Bytes: image } }), {
      abortSignal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    return linesFromBlocks(res.Blocks ?? []);
  } catch (err) {
    throw classifyOcrError(err);
  }
}
