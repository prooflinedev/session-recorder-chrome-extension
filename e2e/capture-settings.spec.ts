import { test, expect, extUrl, dispatch } from './support';

type RecordingState = {
  recording: boolean;
  session?: {
    settings: {
      inlineBodyCapBytes: number;
      assetBodyCapBytes: number;
      screenshotPolicy: string;
      hoverDwellMs: number;
    };
  };
};

test('a recording uses the saved custom body caps when the slider is unchanged', async ({
  context,
  background,
  extensionId,
}) => {
  const options = await context.newPage();
  await options.goto(extUrl(extensionId, 'options.html#capture'));
  await options.getByLabel('Inline body cap (KB)').fill('512');
  await options.getByLabel('Asset body cap (KB)').fill('512');
  await options.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(options.getByRole('status').getByText('Saved')).toBeVisible();

  const panel = await context.newPage();
  await panel.goto(extUrl(extensionId, 'sidepanel.html'));
  await panel.getByRole('button', { name: 'Capture options', exact: true }).click();
  await expect(panel.getByText('Custom capture settings. Move the slider to apply a preset.')).toBeVisible();

  const target = await context.newPage();
  await target.goto('/');
  await target.bringToFront();
  await panel.evaluate(() => {
    document.querySelector<HTMLButtonElement>('button[aria-label="Start recording"]')!.click();
  });

  await expect.poll(async () =>
    (await dispatch<RecordingState>(background, { kind: 'session/getState' })).recording,
  ).toBe(true);
  const state = await dispatch<RecordingState>(background, { kind: 'session/getState' });
  expect(state.session?.settings).toMatchObject({
    inlineBodyCapBytes: 512 * 1024,
    assetBodyCapBytes: 512 * 1024,
  });
  await dispatch(background, { kind: 'session/stop' });
});

test('a deliberate slider change applies immediately even while saving is delayed', async ({
  context,
  background,
  extensionId,
}) => {
  const panel = await context.newPage();
  await panel.goto(extUrl(extensionId, 'sidepanel.html'));
  await panel.getByRole('button', { name: 'Capture options', exact: true }).click();
  const slider = panel.locator('input.detail-pop__range');
  await expect(slider).toHaveValue('2');

  await panel.evaluate(() => {
    const save = chrome.storage.local.set.bind(chrome.storage.local);
    chrome.storage.local.set = async (items) => {
      (window as unknown as { saving: boolean }).saving = true;
      await new Promise((resolve) => setTimeout(resolve, 5000));
      return save(items);
    };
  });
  await slider.fill('3');
  await expect.poll(() => panel.evaluate(() =>
    (window as unknown as { saving?: boolean }).saving,
  )).toBe(true);

  const target = await context.newPage();
  await target.goto('/');
  await target.bringToFront();
  await panel.evaluate(() => {
    document.querySelector<HTMLButtonElement>('button[aria-label="Start recording"]')!.click();
  });
  await expect.poll(async () =>
    (await dispatch<RecordingState>(background, { kind: 'session/getState' })).recording,
  ).toBe(true);
  const state = await dispatch<RecordingState>(background, { kind: 'session/getState' });
  expect(state.session?.settings).toMatchObject({
    screenshotPolicy: 'every-interaction',
    hoverDwellMs: 350,
    inlineBodyCapBytes: 1024 * 1024,
    assetBodyCapBytes: 8 * 1024 * 1024,
  });
  await dispatch(background, { kind: 'session/stop' });
});

test('custom settings saved while the panel is open apply to the next recording', async ({
  context,
  background,
  extensionId,
}) => {
  const panel = await context.newPage();
  await panel.goto(extUrl(extensionId, 'sidepanel.html'));
  await panel.getByRole('button', { name: 'Capture options', exact: true }).click();
  await expect(panel.locator('input.detail-pop__range')).toHaveValue('2');

  const options = await context.newPage();
  await options.goto(extUrl(extensionId, 'options.html#capture'));
  await options.getByLabel('Inline body cap (KB)').fill('512');
  await options.getByLabel('Asset body cap (KB)').fill('512');
  await options.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(options.getByRole('status').getByText('Saved')).toBeVisible();
  await expect(panel.getByText('Custom capture settings. Move the slider to apply a preset.')).toBeVisible();

  const target = await context.newPage();
  await target.goto('/');
  await target.bringToFront();
  await panel.evaluate(() => {
    document.querySelector<HTMLButtonElement>('button[aria-label="Start recording"]')!.click();
  });
  await expect.poll(async () =>
    (await dispatch<RecordingState>(background, { kind: 'session/getState' })).recording,
  ).toBe(true);
  const state = await dispatch<RecordingState>(background, { kind: 'session/getState' });
  expect(state.session?.settings).toMatchObject({
    inlineBodyCapBytes: 512 * 1024,
    assetBodyCapBytes: 512 * 1024,
  });
  await dispatch(background, { kind: 'session/stop' });
});

test('a failed preset save restores the effective setting and reports the error', async ({
  context,
  background,
  extensionId,
}) => {
  const panel = await context.newPage();
  await panel.goto(extUrl(extensionId, 'sidepanel.html'));
  await panel.getByRole('button', { name: 'Capture options', exact: true }).click();
  const slider = panel.locator('input.detail-pop__range');
  await expect(slider).toHaveValue('2');
  await panel.evaluate(() => {
    chrome.storage.local.set = async () => {
      throw new Error('Synthetic settings save failure');
    };
  });
  await slider.fill('3');
  await expect(panel.getByText('Synthetic settings save failure')).toBeVisible();
  await expect(slider).toHaveValue('2');

  const target = await context.newPage();
  await target.goto('/');
  await target.bringToFront();
  await panel.evaluate(() => {
    document.querySelector<HTMLButtonElement>('button[aria-label="Start recording"]')!.click();
  });
  await expect.poll(async () =>
    (await dispatch<RecordingState>(background, { kind: 'session/getState' })).recording,
  ).toBe(true);
  const state = await dispatch<RecordingState>(background, { kind: 'session/getState' });
  expect(state.session?.settings).toMatchObject({
    inlineBodyCapBytes: 256 * 1024,
    assetBodyCapBytes: 2 * 1024 * 1024,
  });
  await dispatch(background, { kind: 'session/stop' });
});
