import { test, expect } from '@playwright/test';

const origin = 'http://127.0.0.1:8127';
for (const renderer of ['vue', 'legacy']) {
    test.describe('independent telemetry ' + renderer, () => {
        let fixture, csrf, commands, release, held;
        async function metadata(page) {
            const response = await page.request.get('/__browser-fixtures/device-loading');
            expect(response.status()).toBe(200);
            expect(response.headers()['content-type']).toContain('application/json');
            const data = await response.json();
            expect(data.principal).toBe('owner@browser.example.test');
            return data;
        }
        function device(kind = 'sparse') {
            return fixture.devices.find((item) => item.serial.endsWith(kind.toUpperCase()));
        }
        function path(item = device()) {
            return renderer === 'vue'
                ? '/devices/' + item.id
                : '/__browser-fixtures/devices/' + item.id + '/legacy';
        }
        function section(page, name) {
            return renderer === 'vue'
                ? page.locator('#device-panel-' + (name === 'status' ? 'overview' : 'history'))
                : page.locator(
                      name === 'status' ? '[data-status-section]' : '#solar-tracker-graphs',
                  );
        }
        function stamp(page) {
            return page.locator(renderer === 'vue' ? '.reading-time' : '[data-reading-time]');
        }
        async function historyTab(page) {
            if (renderer === 'vue')
                await page.getByRole('tab', { name: 'History', exact: true }).click();
        }
        async function statusTab(page) {
            if (renderer === 'vue')
                await page.getByRole('tab', { name: 'Overview', exact: true }).click();
        }
        async function healthyStatus(page, empty = false) {
            await statusTab(page);
            if (empty) await expect(stamp(page)).toContainText('No telemetry received yet');
            else {
                await expect(stamp(page)).not.toContainText(/Loading|unavailable|No telemetry/);
                await expect(
                    page.locator(renderer === 'vue' ? '.device-metrics' : '[data-status-section]'),
                ).toContainText('68');
            }
        }
        function remote(page) {
            return page.locator(renderer === 'vue' ? '#remote-mode' : '#remote-control-mode');
        }
        async function healthyHistory(page, empty = false) {
            await historyTab(page);
            if (empty)
                await expect(section(page, 'history')).toContainText(
                    'No telemetry was recorded for this time range.',
                );
            else if (renderer === 'vue')
                await expect(section(page, 'history')).toContainText('3 raw readings');
            else
                await expect
                    .poll(() =>
                        page.evaluate(
                            () =>
                                window.Chart?.getChart(
                                    document.querySelector('[data-chart="temperature"]'),
                                )?.data.datasets[0].data.length,
                        ),
                    )
                    .toBe(3);
        }
        async function holdHistory(page, { faultFirst = false } = {}) {
            const events = [];
            const gate = new Promise((resolve) => {
                release = resolve;
            });
            await page.route(
                (url) =>
                    url.pathname === '/devices/' + device().id + '/telemetry' &&
                    url.search === '?section=history',
                async (route) => {
                    const event = {
                        request: route.request(),
                        id: events.length + 1,
                        start: performance.now(),
                    };
                    events.push(event);
                    const response = await route.fetch();
                    expect(response.status()).toBe(200);
                    expect(response.headers()['content-type']).toContain('application/json');
                    const payload = await response.json();
                    expect(payload.graph.points.length).toBe(3);
                    if (faultFirst && events.length === 1) {
                        await route.fulfill({
                            status: 503,
                            contentType: 'application/json',
                            body: '{"error":"synthetic history fault"}',
                        });
                        return;
                    }
                    held.push(
                        (async () => {
                            await gate;
                            try {
                                await route.fulfill({ response });
                            } catch {
                                /* Already cancelled by the real client deadline or teardown. */
                            }
                        })(),
                    );
                    await held.at(-1);
                },
            );
            return events;
        }
        test.beforeEach(async ({ page, context }) => {
            commands = [];
            held = [];
            release = () => {};
            await context.route('**/*', (route) => {
                const request = route.request(),
                    url = new URL(request.url());
                if (url.href === 'https://cdn.jsdelivr.net/npm/chart.js')
                    return route.fulfill({ path: 'node_modules/chart.js/dist/chart.umd.js' });
                if (/bootstrap.*\.css$/.test(url.pathname))
                    return route.fulfill({
                        path: 'node_modules/bootstrap/dist/css/bootstrap.min.css',
                    });
                if (url.origin !== origin) return route.abort();
                if (
                    url.pathname === '/update-solar-tracker' ||
                    /^\/api\/remote-control/.test(url.pathname)
                ) {
                    commands.push({ method: request.method(), path: url.pathname });
                    return route.abort();
                }
                return route.continue();
            });
            await page.goto('/login');
            await page
                .getByLabel('Email address', { exact: true })
                .fill('owner@browser.example.test');
            await page.getByLabel('Password', { exact: true }).fill('browser-test-password');
            await page.getByRole('button', { name: 'Login', exact: true }).click();
            await expect(page).toHaveURL(/\/dashboard$/);
            csrf = await page.locator('meta[name="csrf-token"]').getAttribute('content');
            const setup = await page.request.post('/__browser-fixtures/device-loading', {
                headers: { 'X-CSRF-TOKEN': csrf },
                data: {},
            });
            expect(setup.status()).toBe(201);
            fixture = await metadata(page);
            expect(fixture.devices.map((item) => item.readings)).toEqual([0, 3, 9005]);
        });
        test.afterEach(async ({ page }) => {
            release();
            await Promise.all(held);
            const after = await metadata(page);
            expect(after.command_hash).toBe(fixture.command_hash);
            expect(after.counts).toEqual(fixture.counts);
            expect(commands).toEqual([]);
            expect(
                (
                    await page.request.delete('/__browser-fixtures/device-loading', {
                        headers: { 'X-CSRF-TOKEN': csrf },
                    })
                ).status(),
            ).toBe(204);
        });

        test('status is usable while real history delivery is pending, without resetting controls or themes', async ({
            page,
        }) => {
            await holdHistory(page);
            await page.goto(path());
            await healthyStatus(page);
            const input = await remote(page).elementHandle();
            await expect(remote(page)).toBeChecked();
            await historyTab(page);
            await expect(
                section(page, 'history').getByText('Loading history…', { exact: true }),
            ).toBeVisible();
            await expect(
                section(page, 'history').getByText(
                    'No telemetry was recorded for this time range.',
                    { exact: true },
                ),
            ).not.toBeVisible();
            for (const theme of ['dark', 'light']) {
                await page.evaluate((theme) => {
                    document.documentElement.dataset.theme = theme;
                    window.dispatchEvent(new CustomEvent('obsidian:theme-changed'));
                }, theme);
                await expect(
                    section(page, 'history').getByText('Loading history…', { exact: true }),
                ).toBeVisible();
            }
            release();
            await Promise.all(held);
            await healthyHistory(page);
            await healthyStatus(page);
            expect(await remote(page).evaluate((node, original) => node === original, input)).toBe(
                true,
            );
            expect(
                await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1),
            ).toBe(true);
        });

        for (const failed of ['status', 'history'])
            for (const malformed of [false, true]) {
                test(
                    (malformed ? 'malformed ' : 'failed ') +
                        failed +
                        ' retries only itself and preserves the healthy section',
                    async ({ page }) => {
                        const counts = { status: 0, history: 0 };
                        await page.route(
                            (url) => url.pathname === '/devices/' + device().id + '/telemetry',
                            async (route) => {
                                const name = new URL(route.request().url()).searchParams.get(
                                    'section',
                                );
                                expect(['status', 'history']).toContain(name);
                                counts[name]++;
                                const response = await route.fetch();
                                expect(response.status()).toBe(200);
                                if (name === failed && counts[name] === 1)
                                    await route.fulfill({
                                        status: malformed ? 200 : 503,
                                        contentType: 'application/json',
                                        body: malformed ? '{}' : '{"error":"synthetic failure"}',
                                    });
                                else await route.fulfill({ response });
                            },
                        );
                        await page.goto(path());
                        if (failed === 'history') await healthyStatus(page);
                        else await healthyHistory(page);
                        if (failed === 'history') await historyTab(page);
                        else await statusTab(page);
                        const pane = section(page, failed);
                        await expect(pane.getByRole('alert')).toContainText('Could not load');
                        await expect(pane).not.toContainText('No telemetry received yet');
                        await pane
                            .getByRole('button', {
                                name:
                                    failed === 'history' ? 'Retry history' : 'Retry latest reading',
                                exact: true,
                            })
                            .click();
                        await healthyStatus(page);
                        await healthyHistory(page);
                        expect(counts).toEqual({
                            status: failed === 'status' ? 2 : 1,
                            history: failed === 'history' ? 2 : 1,
                        });
                        await expect(remote(page)).toBeChecked();
                    },
                );
            }

        test('empty and long-history devices stay isolated through list/direct navigation and late completion', async ({
            page,
        }) => {
            await holdHistory(page);
            await page.goto(path());
            await healthyStatus(page);
            if (renderer === 'vue') {
                await page.getByRole('link', { name: 'Dashboard', exact: true }).first().click();
                await page.getByRole('link', { name: device('empty').name, exact: true }).click();
            } else await page.goto(path(device('empty')));
            release();
            await Promise.all(held);
            await healthyStatus(page, true);
            await healthyHistory(page, true);
            await page.goto(path(device('dense')));
            await healthyStatus(page);
            await historyTab(page);
            if (renderer === 'vue')
                await expect(section(page, 'history')).toContainText('9000 raw readings');
            else
                await expect
                    .poll(() =>
                        page.evaluate(
                            () =>
                                window.Chart?.getChart(
                                    document.querySelector('[data-chart="temperature"]'),
                                )?.data.datasets[0].data.length,
                        ),
                    )
                    .toBe(9000);
        });

        test('virtual polling pauses while hidden and a pending history cannot lock out status', async ({
            page,
        }) => {
            await page.clock.install();
            await holdHistory(page);
            let statusRequests = 0;
            page.on('request', (request) => {
                const url = new URL(request.url());
                if (
                    url.pathname === '/devices/' + device().id + '/telemetry' &&
                    url.search === '?section=status'
                )
                    statusRequests++;
            });
            await page.goto(path());
            await healthyStatus(page);
            await page.clock.fastForward(61000);
            await expect.poll(() => statusRequests).toBe(2);
            await page.evaluate(() => {
                Object.defineProperty(document, 'hidden', { configurable: true, value: true });
                document.dispatchEvent(new Event('visibilitychange'));
            });
            const before = statusRequests;
            await page.clock.fastForward(180000);
            expect(statusRequests).toBe(before);
            release();
            await Promise.all(held);
            await page.evaluate(() => {
                Object.defineProperty(document, 'hidden', { configurable: true, value: false });
                document.dispatchEvent(new Event('visibilitychange'));
            });
            await page.clock.fastForward(1);
            await expect.poll(() => statusRequests).toBe(before + 1);
            await healthyStatus(page);
        });

        for (const retry of [false, true]) {
            test(
                'native 60000ms history ' +
                    (retry
                        ? 'retry receives a fresh full deadline'
                        : 'initial deadline preserves healthy status'),
                async ({ page }, testInfo) => {
                    test.setTimeout(100000);
                    const events = await holdHistory(page, { faultFirst: retry });
                    await page.goto(path());
                    await healthyStatus(page);
                    await historyTab(page);
                    const pane = section(page, 'history');
                    if (retry) {
                        await expect(pane.getByRole('alert')).toBeVisible();
                        await pane
                            .getByRole('button', { name: 'Retry history', exact: true })
                            .click();
                        await expect.poll(() => events.length).toBe(2);
                        expect(events[1].request).not.toBe(events[0].request);
                    } else await expect.poll(() => events.length).toBe(1);
                    const attempt = events.at(-1);
                    // Real unaccelerated time: prove this is not the unrelated 15000ms transport default.
                    await page.waitForTimeout(16000);
                    await expect(pane).toHaveAttribute('aria-busy', 'true');
                    await statusTab(page);
                    await healthyStatus(page);
                    await historyTab(page);
                    await expect(pane.getByRole('alert')).toBeVisible({ timeout: 65000 });
                    const elapsed = performance.now() - attempt.start;
                    expect(elapsed).toBeGreaterThanOrEqual(59000);
                    expect(elapsed).toBeLessThanOrEqual(75000);
                    await healthyStatus(page);
                    await expect(remote(page)).toBeChecked();
                    await testInfo.attach('native-deadline.json', {
                        body: Buffer.from(
                            JSON.stringify({
                                renderer,
                                project: testInfo.project.name,
                                retry,
                                request_id: attempt.id,
                                elapsed_ms: elapsed,
                                injected:
                                    'delivery held only after real loopback route.fetch completed',
                                virtual_time: false,
                                commands: commands.length,
                            }),
                        ),
                        contentType: 'application/json',
                    });
                },
            );
        }
    });
}
