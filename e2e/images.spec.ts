import { test, expect } from '@playwright/test';

const FIXTURE_DIRECTORY = 'e2e/fixtures/images';

async function importImage(page: import('@playwright/test').Page, name: string) {
  await page.goto('/');
  await page
    .getByLabel('Import selected files', { exact: true })
    .setInputFiles(`${FIXTURE_DIRECTORY}/${name}`);
}

for (const [name, width] of [
  ['sample.png', 320],
  ['sample.jpg', 320],
  ['sample.gif', 320],
  ['sample.webp', 320],
] as const) {
  test(`previews ${name} in a sandboxed frame`, async ({ page }) => {
    await importImage(page, name);
    const frame = page.frameLocator('iframe');
    await expect(frame.locator('#image')).toHaveJSProperty('naturalWidth', width);
    await expect(page.locator('iframe')).toHaveAttribute('sandbox', 'allow-scripts');
    await expect(page.getByText(/320 × 200 px/)).toBeVisible();
  });
}

test('fills the document pane instead of sizing to its content', async ({ page }) => {
  await importImage(page, 'sample.png');
  const pane = page.locator('.image-preview');
  await expect(pane).toBeVisible();
  const shareOfParent = await pane.evaluate(
    (element) =>
      element.getBoundingClientRect().width / element.parentElement!.getBoundingClientRect().width,
  );
  expect(shareOfParent).toBeGreaterThan(0.99);
});

test('renders an SVG without running its script', async ({ page }) => {
  await importImage(page, 'diagram.svg');
  await expect(page.frameLocator('iframe').locator('#image')).toHaveJSProperty('naturalWidth', 240);
  await expect(page.getByText(/240 × 120 px/)).toBeVisible();
  await expect.poll(() => page.title()).not.toBe('svg-script-ran');
});

test('toggles between fit-to-pane and actual size', async ({ page }) => {
  await importImage(page, 'sample.png');
  const frame = page.frameLocator('iframe');
  const stage = frame.locator('#stage');
  await expect(stage).not.toHaveClass(/actual/);
  await page.getByRole('button', { name: 'Show image at actual size' }).click();
  await expect(stage).toHaveClass(/actual/);
  await page.getByRole('button', { name: 'Fit image to pane' }).click();
  await expect(stage).not.toHaveClass(/actual/);
});
