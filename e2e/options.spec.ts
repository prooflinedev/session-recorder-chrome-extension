/**
 * Options persistence: saving the transcription config writes it to
 * chrome.storage.local (the same key the background reads at transcription time).
 */
import { test, expect, extUrl } from './support';

test('persists transcription settings to chrome.storage.local', async ({
  context,
  background,
  extensionId,
}) => {
  const page = await context.newPage();
  await page.goto(extUrl(extensionId, 'options.html#transcription'));

  const section = page
    .locator('section.settings__section')
    .filter({ has: page.getByRole('heading', { name: 'Transcription' }) });

  await section.getByRole('combobox').selectOption('deepgram');
  await section.locator('input[type="password"]').fill('test-key-123');
  await section.getByRole('button', { name: 'Save' }).click();

  // Confirmation badge appears.
  await expect(page.getByText(/saved/i).first()).toBeVisible();

  // The background can read it back from storage.
  const stored = await background.evaluate(async () => {
    const got = await chrome.storage.local.get('transcription');
    return got.transcription as { provider?: string; apiKey?: string } | undefined;
  });
  expect(stored?.provider).toBe('deepgram');
  expect(stored?.apiKey).toBe('test-key-123');
});

test('tests OpenAI gpt-4o-transcribe with json response format and WAV audio', async ({
  context,
  extensionId,
}) => {
  const page = await context.newPage();
  let capturedMultipart = '';
  let capturedAuth = '';

  await context.route('https://api.openai.com/v1/audio/transcriptions', async (route) => {
    const req = route.request();
    capturedAuth = req.headers()['authorization'] ?? '';
    capturedMultipart = req.postDataBuffer()?.toString('latin1') ?? '';
    await route.fulfill({ status: 200, json: { text: '' } });
  });

  await page.goto(extUrl(extensionId, 'options.html#transcription'));

  const section = page
    .locator('section.settings__section')
    .filter({ has: page.getByRole('heading', { name: 'Transcription' }) });

  await section.getByRole('combobox').selectOption('openai');
  const baseUrlInput = section.getByLabel('Base URL');
  const modelInput = section.getByLabel('Model');
  await expect(modelInput).toHaveAttribute('placeholder', 'gpt-4o-transcribe');
  await baseUrlInput.fill('https://stt.example.com/v1');
  await expect(modelInput).toHaveAttribute('placeholder', 'whisper-1');
  await baseUrlInput.fill('');
  await expect(modelInput).toHaveAttribute('placeholder', 'gpt-4o-transcribe');

  await section.locator('input[type="password"]').fill('sk-e2e-test');
  await section.getByRole('button', { name: 'Test' }).click();

  await expect(
    section.getByText('Success: provider reachable (empty transcript for silence).'),
  ).toBeVisible();

  expect(capturedAuth).toBe('Bearer sk-e2e-test');
  expect(capturedMultipart).toContain('name="model"\r\n\r\ngpt-4o-transcribe');
  expect(capturedMultipart).toContain('name="response_format"\r\n\r\njson');
  expect(capturedMultipart).not.toContain('verbose_json');
  expect(capturedMultipart).toContain('filename="audio.wav"');
  expect(capturedMultipart).toContain('Content-Type: audio/wav');
  expect(capturedMultipart).toContain('RIFF');
});
