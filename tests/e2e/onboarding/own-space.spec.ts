import { test, expect } from '@playwright/test';

/**
 * A new user starts in their own space, in nobody's organization, and can set
 * up their own enterprise, organization and team from there.
 */
test('a new user starts alone, then creates an enterprise, an organization and a team', async ({
  page,
}) => {
  test.setTimeout(90000);
  const stamp = String(Date.now()).slice(-7);
  const company = `Acme ${stamp}`;
  const switcher = page.getByRole('button', { name: /Switch organization and team/i });

  await page.goto('/app?mode=signup');
  await page.getByPlaceholder('Jane').fill(`Os${stamp}`);
  await page.getByPlaceholder('Doe').fill('User');
  await page.getByPlaceholder('you@example.com').fill(`ownspace${stamp}@example.com`);
  await page.getByPlaceholder('••••••••').first().fill('TestPassword123!');
  await page.getByPlaceholder('••••••••').last().fill('TestPassword123!');
  await page.getByRole('button', { name: 'Create account' }).click();
  await expect(page.getByText(/✓.*is available/)).toBeVisible({ timeout: 15000 });
  await page.getByRole('button', { name: 'Claim username' }).click();
  await expect(page).toHaveURL(/\/app\/dashboard/, { timeout: 15000 });
  await expect(page.getByRole('heading', { name: 'Complete Initial Setup' })).toHaveCount(0);
  await expect(switcher).toHaveAccessibleName(/Current: Personal$/);

  // With no organization there is no team to create, so every way in starts an enterprise.
  const dialog = page.getByRole('dialog');
  await expect(page.getByRole('button', { name: 'Create Team' })).toHaveCount(0);
  await page.getByRole('button', { name: 'Create an enterprise' }).click();
  await expect(dialog.getByRole('heading', { name: 'Create Enterprise' })).toBeVisible();
  await dialog.getByRole('button', { name: 'Cancel' }).click();
  await switcher.click();
  await page.getByRole('button', { name: '+ New team' }).click();
  await expect(page.getByPlaceholder('Team name')).toHaveCount(0);
  await dialog.getByRole('button', { name: 'Create an enterprise' }).click();
  await expect(page).toHaveURL(/\/app\/enterprise/);
  await expect(page.getByText('You are not in an organization yet')).toBeVisible();
  await page.getByRole('button', { name: 'Create an enterprise' }).click();

  // A taken slug is reported and blocks Create.
  await dialog.getByLabel('Name').fill('Default Enterprise');
  await expect(dialog.getByText('✗ Slug is already taken')).toBeVisible();
  await dialog.getByLabel('Name').fill(company);
  await expect(dialog.getByText('✓ Slug is available')).toBeVisible();
  await dialog.getByRole('button', { name: 'Create', exact: true }).click();
  await expect(page.getByRole('heading', { name: company })).toBeVisible();

  await expect(page.getByText('Create your first organization')).toBeVisible();
  await page.getByRole('button', { name: 'New organization' }).last().click();
  await dialog.getByLabel('Name').fill(`${company} Org`);
  await expect(dialog.getByText('✓ Slug is available')).toBeVisible();
  await dialog.getByRole('button', { name: 'Create', exact: true }).click();
  await expect(switcher).toContainText(`${company} Org`);

  await switcher.click();
  await page.getByRole('button', { name: '+ New team' }).click();
  await page.getByPlaceholder('Team name').fill('Builders');
  await page.getByRole('dialog').getByRole('button', { name: 'Create', exact: true }).click();
  await expect(switcher).toContainText('Builders');

  // A second enterprise from the switcher, and back again.
  const enterprises = page.getByRole('button', { name: 'Switch enterprise' });
  await enterprises.click();
  await page.getByRole('menuitem', { name: 'New enterprise' }).click();
  await dialog.getByLabel('Name').fill(`Second ${stamp}`);
  await expect(dialog.getByText('✓ Slug is available')).toBeVisible();
  await dialog.getByRole('button', { name: 'Create', exact: true }).click();
  await expect(page.getByRole('heading', { name: `Second ${stamp}` })).toBeVisible();
  await enterprises.click();
  await page.getByRole('menuitem', { name: company }).click();
  await expect(page.getByRole('heading', { name: company, exact: true })).toBeVisible();
});
