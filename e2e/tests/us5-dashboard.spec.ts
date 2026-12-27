import { expect, test } from '@playwright/test';

import { expectNoA11yViolations } from '../fixtures/a11y';

/**
 * US5 e2e (T021): login → all nine areas → 18 agents → axe → reduced motion.
 * Requires the stack running (api :3001, web via E2E_BASE_URL) with a seeded DB.
 */

const OWNER = { email: 'owner@example.test', password: 'retro-office-flux-88!' };
const AREAS = [
  'Clock Tower',
  'Hawkins Lab',
  'The Arcade',
  'The Garage',
  'Ghost Lab',
  'The Front Desk',
  'The Video Store',
  'The Mall',
  'The Memory Vault',
];

test.beforeEach(async ({ page }) => {
  // Idempotent owner setup, then UI login.
  await page.request.post('/api/v1/auth/setup', { data: OWNER }).catch(() => {});
  await page.goto('/login');
  await page.getByLabel('Email').fill(OWNER.email);
  await page.getByLabel(/Password/).fill(OWNER.password);
  await page.getByRole('button', { name: 'Enter the office' }).click();
  await page.waitForURL('**/clock-tower');
});

test('login page passes WCAG AA checks', async ({ page }) => {
  await page.goto('/login');
  await expectNoA11yViolations(page);
});

test('all nine office areas are reachable and accessible', async ({ page }) => {
  for (const areaName of AREAS) {
    await page.getByRole('navigation', { name: 'Office areas' }).getByRole('link', { name: areaName }).click();
    await expect(page.getByRole('heading', { level: 1 })).toHaveText(areaName);
  }
  await expectNoA11yViolations(page);
});

test('agent directory lists exactly 18 agents with the MOCK banner visible', async ({ page }) => {
  await page.goto('/clock-tower/agents');
  await expect(page.getByTestId('agent-card')).toHaveCount(18);
  await expect(page.getByText('MOCK MODE — simulated activity only')).toBeVisible();
  await expectNoA11yViolations(page);
});

test('agent detail shows permissions and blocks policy edits', async ({ page }) => {
  await page.goto('/clock-tower/agents/data');
  await expect(page.getByRole('heading', { level: 1, name: 'DATA', exact: true })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Prohibited operations' })).toBeVisible();
  await expect(page.getByText(/requires\s+an approval request/)).toBeVisible();
  await expectNoA11yViolations(page);
});

test('integrations page distinguishes simulated status and sanitized delivery errors', async ({ page }) => {
  await page.route('**/api/v1/integrations', (route) => route.fulfill({ json: { items: [
    { id: 'github-1', provider: 'github', mode: 'read_only', adapterMode: 'mock', availability: 'simulated',
      status: 'error', message: 'Most recent delivery needs attention.', healthSimulated: true, mock: true,
      error: { code: 'authentication_failed', message: 'The provider rejected the configured credentials.', recovery: 'Check the connector credentials, then retry.' },
      recovery: 'Check the connector credentials, then retry.', capabilityNote: 'GitHub feedback polling is not wired.',
      lastSyncAt: null, lastDeliveryAt: '2026-12-09T12:34:00.000Z' },
    { id: 'trello-1', provider: 'trello', mode: 'read_only', adapterMode: 'mock', availability: 'simulated',
      status: 'mock', message: 'Fixture status.', healthSimulated: true, mock: true,
      error: null, recovery: null, capabilityNote: null, lastSyncAt: null, lastDeliveryAt: null },
  ] } }));
  await page.goto('/clock-tower/integrations');
  await expect(page.getByRole('heading', { level: 1, name: 'Integrations Health' })).toBeVisible();
  await expect(page.getByText('Simulated; no provider probe was made')).toHaveCount(2);
  await expect(page.getByText('Simulated; no provider probe was made').first()).toBeVisible();
  await expect(page.getByText('authentication_failed')).toBeVisible();
  await expect(page.getByText('Check the connector credentials, then retry.')).toBeVisible();
  await expectNoA11yViolations(page);
});

test('reduced-motion toggle disables the CRT overlay', async ({ page }) => {
  const overlay = page.locator('.crt-overlay');
  await expect(overlay).toBeVisible();
  await page.getByRole('button', { name: /Motion:/ }).click();
  await expect(page.locator('html')).toHaveAttribute('data-reduced-motion', 'true');
  await expect(overlay).toBeHidden();
});

test('activity page lets the owner link untrusted GitHub feedback to an existing task', async ({ page }) => {
  let linked = false;
  const feedback = {
    id: 'd4aed260-78d2-44f9-a9c2-0f94436b40ca', authorLogin: 'external-reviewer',
    bodyExcerpt: '<script>untrusted note</script>', sourceUrl: 'https://github.com/acme/office/pull/42#discussion_r12',
    state: 'pending', taskId: null, taskTitle: null, assigneeAgentId: 'data', provenance: 'untrusted', receivedAt: new Date().toISOString(),
  };
  const issueComment = {
    ...feedback, id: 'd4aed260-78d2-44f9-a9c2-0f94436b40cb', externalType: 'issue_comment',
    bodyExcerpt: 'Issue comment', sourceUrl: 'https://github.com/acme/office/issues/43#issuecomment-13',
  };
  await page.route('**/api/v1/feedback**', async (route) => {
    if (route.request().method() === 'POST') {
      linked = true;
      await route.fulfill({ json: { ...feedback, state: 'linked', taskId: 'aeb8401e-1ce0-4326-ac6d-6ca9f4ceab9d', taskTitle: 'Existing task' } });
      return;
    }
    await route.fulfill({ json: { items: linked ? [{ ...feedback, state: 'linked', taskId: 'aeb8401e-1ce0-4326-ac6d-6ca9f4ceab9d', taskTitle: 'Existing task' }] : [feedback, issueComment] } });
  });
  await page.route('**/api/v1/tasks**', (route) => route.fulfill({ json: { items: [{ id: 'aeb8401e-1ce0-4326-ac6d-6ca9f4ceab9d', title: 'Existing task' }] } }));

  await page.goto('/clock-tower/activity');
  await expect(page.getByRole('heading', { name: 'GitHub review feedback' })).toBeVisible();
  await expect(page.getByText('<script>untrusted note</script>')).toBeVisible();
  await expect(page.getByText('Linking requires a GitHub pull request URL.')).toBeVisible();
  await expect(page.getByRole('combobox', { name: 'Link to existing task' })).toHaveCount(1);
  await page.getByRole('combobox', { name: 'Link to existing task' }).selectOption('aeb8401e-1ce0-4326-ac6d-6ca9f4ceab9d');
  await page.getByRole('button', { name: 'Link feedback' }).click();
  await expect(page.getByText('Linked to Existing task')).toBeVisible();
  await expectNoA11yViolations(page);
});

test('task detail shows bounded untrusted memory provenance on result artifacts', async ({ page }) => {
  const taskId = '10000000-0000-4000-8000-000000000001';
  const task = {
    id: taskId, title: 'Review imported maintenance report', description: 'Check the cache timeout claim.',
    status: 'ready', priority: 3, simulated: false, assigneeAgentId: 'data', parentTaskId: null,
  };
  const deep = {
    task,
    subtasks: [],
    dependencies: [],
    handoffs: [],
    artifacts: [
      {
        id: '20000000-0000-4000-8000-000000000001', taskId, agentId: 'data', kind: 'text',
        title: 'Result: Review imported maintenance report', content: 'The evidence needs owner review.', simulated: false,
        createdAt: new Date().toISOString(),
        memoryProvenance: {
          trustStatus: 'untrusted',
          sources: [{
            id: '30000000-0000-4000-8000-000000000001', title: 'Imported maintenance report',
            sourceAttribution: 'external report', verificationStatus: 'untrusted',
          }],
        },
      },
      {
        id: '20000000-0000-4000-8000-000000000002', taskId, agentId: 'data', kind: 'text',
        title: 'Other result', content: 'No untrusted memory used.', simulated: false,
        createdAt: new Date().toISOString(), memoryProvenance: null,
      },
    ],
    runs: [],
    totals: { tokensUsed: 0, costCents: 0, execMs: 0 },
  };
  await page.route('**/api/v1/tasks', (route) => route.fulfill({ json: { items: [task] } }));
  await page.route(`**/api/v1/tasks/${taskId}`, (route) => route.fulfill({ json: deep }));
  await page.route(`**/api/v1/tasks/${taskId}/timeline`, (route) => route.fulfill({ json: { items: [] } }));

  await page.goto('/clock-tower/tasks');
  await page.getByTestId('task-card').click();

  const drawer = page.getByRole('dialog', { name: 'Task detail' });
  const provenance = drawer.getByRole('region', { name: 'Untrusted memory provenance' });
  await expect(provenance).toContainText('Untrusted memory used');
  await expect(provenance).toContainText('Imported maintenance report');
  await expect(provenance).toContainText('external report');
  await expect(drawer.getByText('Untrusted memory used', { exact: true })).toHaveCount(1);
  await expectNoA11yViolations(page);
});

test('task detail shows the author, safe source link, and trust status for GitHub feedback drafts', async ({ page }) => {
  const taskId = '40000000-0000-4000-8000-000000000001';
  const sourceUrl = 'https://github.com/acme/office/pull/42#discussion_r12';
  const task = {
    id: taskId, title: 'Review external feedback', description: '', status: 'review', priority: 3,
    simulated: false, assigneeAgentId: 'data', parentTaskId: null,
  };
  const deep = {
    task,
    subtasks: [],
    dependencies: [],
    handoffs: [],
    artifacts: [
      {
        id: '50000000-0000-4000-8000-000000000001', taskId, agentId: 'data',
        kind: 'github_feedback_response_draft', title: 'Response draft',
        content: 'We will investigate this finding.', simulated: false, createdAt: new Date().toISOString(),
        memoryProvenance: null,
        feedbackProvenance: {
          id: '60000000-0000-4000-8000-000000000001', authorLogin: 'external-reviewer',
          sourceUrl, trustStatus: 'untrusted',
        },
      },
      {
        id: '50000000-0000-4000-8000-000000000002', taskId, agentId: 'data',
        kind: 'github_feedback_response_draft', title: 'Legacy source draft',
        content: 'This source is not a valid GitHub URL.', simulated: false, createdAt: new Date().toISOString(),
        memoryProvenance: null,
        feedbackProvenance: {
          id: '60000000-0000-4000-8000-000000000002', authorLogin: null,
          sourceUrl: 'javascript:alert(1)', trustStatus: 'untrusted',
        },
      },
    ],
    runs: [], totals: { tokensUsed: 0, costCents: 0, execMs: 0 },
  };
  await page.route('**/api/v1/tasks', (route) => route.fulfill({ json: { items: [task] } }));
  await page.route(`**/api/v1/tasks/${taskId}`, (route) => route.fulfill({ json: deep }));
  await page.route(`**/api/v1/tasks/${taskId}/timeline`, (route) => route.fulfill({ json: { items: [] } }));

  await page.goto('/clock-tower/tasks');
  await page.getByTestId('task-card').click();

  const drawer = page.getByRole('dialog', { name: 'Task detail' });
  const provenance = drawer.getByRole('region', { name: 'GitHub feedback provenance' }).first();
  const fallbackProvenance = drawer.getByRole('region', { name: 'GitHub feedback provenance' }).nth(1);
  await expect(provenance).toContainText('Untrusted GitHub feedback');
  await expect(provenance).toContainText('external-reviewer');
  await expect(provenance.getByRole('link', { name: 'Open GitHub source' })).toHaveAttribute('href', sourceUrl);
  await expect(provenance.getByRole('link', { name: 'Open GitHub source' })).toHaveAttribute('rel', 'noreferrer');
  await expect(fallbackProvenance).toContainText('Unknown author');
  await expect(fallbackProvenance.getByRole('link')).toHaveCount(0);
  await expectNoA11yViolations(page);
});
