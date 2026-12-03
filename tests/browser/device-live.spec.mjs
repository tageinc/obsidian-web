import { test, expect } from '@playwright/test';
import { datetimeInput } from '../../resources/js/features/solar-tracker/historyRange.js';

test.use({ timezoneId: 'Asia/Tokyo' });

test('viewed device refreshes readings every minute and preserves a chosen history range', async ({
    page,
    context,
    request,
}) => {
    const createdReadings = [];
    const commands = [];
    const refreshRequests = [];
    const telemetryPath = '/devices/1/telemetry';
    const telemetryRoute = (url) => url.pathname === telemetryPath;
    await context.route('**/*', (route) => {
        const incoming = route.request();
        const url = new URL(incoming.url());
        if (url.origin !== 'http://127.0.0.1:8127') return route.abort();
        if (/remote-control/.test(url.pathname) && incoming.method() !== 'GET') {
            commands.push(url.pathname);
            return route.abort();
        }
        return route.continue();
    });
    page.on('request', (incoming) => {
        if (new URL(incoming.url()).pathname === telemetryPath) refreshRequests.push(incoming);
    });
    const now = Math.floor(Date.now() / 1000) * 1000 + 5000;
    await page.clock.install({ time: now - 1000 });
    await page.clock.pauseAt(now);

    async function addReading(temp, psAverage, pds, extra = {}) {
        const response = await request.post('/__browser-fixtures/telemetry', {
            data: { temp, ps_avg: psAverage, pds, ...extra },
        });
        expect(response.status()).toBe(201);
        const reading = await response.json();
        createdReadings.push(reading.id);
        return reading;
    }

    async function refreshAfter(milliseconds, expectedStatus = 200) {
        const [response] = await Promise.all([
            page.waitForResponse((response) => {
                const url = new URL(response.url());
                return (
                    url.pathname === telemetryPath && url.searchParams.get('section') === 'status'
                );
            }),
            page.clock.fastForward(milliseconds),
        ]);
        expect(response.status()).toBe(expectedStatus);
        expect(response.request().method()).toBe('GET');
        return response;
    }

    try {
        await page.goto('/login');
        await page.getByLabel('Email address', { exact: true }).fill('owner@browser.example.test');
        await page.getByLabel('Password', { exact: true }).fill('browser-test-password');
        await page.getByRole('button', { name: 'Login', exact: true }).click();
        await page.getByRole('link', { name: 'Browser simulator', exact: true }).click();
        const overview = page.getByRole('tabpanel', { name: 'Overview', exact: true });
        const metric = (label) =>
            overview
                .locator('dl > div')
                .filter({ has: page.locator('dt', { hasText: label }) })
                .locator('dd');
        const status = page.locator('.device-refresh-status');
        const versions = overview.locator('.device-metrics .device-software-versions');
        await expect(metric(/^Temperature$/)).toHaveText('68 °F');
        await expect(metric(/^CTS$/)).toHaveText('Closed');
        await expect(metric(/^CTS$/).locator('.cts-badge')).toHaveCSS(
            'background-color',
            (await page.locator('html').getAttribute('data-theme')) === 'dark'
                ? 'rgb(48, 48, 48)'
                : 'rgb(233, 236, 239)',
        );
        await expect(versions.locator('dd')).toHaveText(['v001.020', 'v0', '00202501220008']);
        await expect(versions).toBeVisible();
        expect(
            await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1),
        ).toBe(true);
        await expect(status).toContainText('every minute');
        await page.getByRole('tab', { name: 'History', exact: true }).click();
        const history = page.getByRole('region', { name: 'Reading history', exact: true });
        await expect(history.locator('.plot-heading')).toContainText('°F');
        const ending = history.getByLabel('Ending at', { exact: true });
        const dateValue = (epoch) => datetimeInput(epoch).replace(/:00$/, '');
        await expect(ending).toHaveValue(dateValue(now));
        await expect(history.getByText('4 raw readings', { exact: true })).toBeVisible();

        const first = await addReading(37.75, 123, 9.5, {
            config_ota: {
                downloaded: {
                    release_id: 'release-new',
                    prefix: 'SP1',
                    version: '2',
                    schema_version: 1,
                },
                applied: {
                    release_id: 'release-new',
                    prefix: 'SP1',
                    version: '2',
                    schema_version: 1,
                },
                persisted: {
                    release_id: 'release-old',
                    prefix: 'SP1',
                    version: '1',
                    schema_version: 1,
                },
                status: 'persistence_failed',
                error: 'storage:write failed',
            },
            firmware_version: '001.021',
            config_version: '003.004',
            prefix: 'SP1',
            cts: 0,
        });
        await page.clock.fastForward(59999);
        expect(refreshRequests).toHaveLength(2);
        const firstResponse = await refreshAfter(1);
        const snapshot = await firstResponse.json();
        expect(snapshot.latest_reading.id).toBe(first.id);
        expect(snapshot.status['Temperature (°C)']).toBe(37.75);
        expect(snapshot.status['Temperature (°F)']).toBe(99.95);
        expect(snapshot.status['CTS state']).toBe('Open');
        expect(snapshot.status['Firmware version']).toBe('001.021');
        expect(snapshot.status['Config version']).toBe('003.004');
        expect(snapshot.status.Prefix).toBe('SP1');
        await expect(ending).toHaveValue(dateValue(now + 60000));
        await expect(history.getByText('5 raw readings', { exact: true })).toBeVisible();
        await page.getByRole('tab', { name: 'Overview', exact: true }).click();
        await expect(metric(/^Temperature$/)).toHaveText('99.95 °F');
        await expect(metric(/^CTS$/)).toHaveText('Open');
        await expect(metric(/^CTS$/).locator('.cts-badge')).toHaveCSS(
            'background-color',
            'rgb(25, 135, 84)',
        );
        await expect(metric(/^PS Average$/)).toHaveText('123');
        await expect(metric(/^PDS$/)).toHaveText('9.5');
        await expect(versions.locator('dd')).toHaveText(['v001.021', 'v003.004', 'SP1']);
        await expect(overview.locator('.configuration-outcomes dd')).toHaveText([
            'v2 · SP1 · release release-new',
            'v2 · SP1 · release release-new',
            'v1 · SP1 · release release-old',
        ]);
        await expect(overview).toContainText('storage:write failed');
        await page.getByRole('tab', { name: 'History', exact: true }).click();

        await history.getByLabel('View', { exact: true }).selectOption('custom');
        const from = history.getByLabel('From', { exact: true });
        const to = history.getByLabel('To', { exact: true });
        const customFrom = dateValue(now - 2 * 3600000);
        const customTo = dateValue(now + 10 * 60000);
        await from.fill(customFrom);
        await to.fill(customTo);
        await history.getByLabel('Measurement', { exact: true }).selectOption('pds');
        await expect(history.getByText('3 raw readings', { exact: true })).toBeVisible();
        await addReading(38.25, 124, 10);
        await refreshAfter(60000);
        await expect(history.getByText('4 raw readings', { exact: true })).toBeVisible();
        await expect(from).toHaveValue(customFrom);
        await expect(to).toHaveValue(customTo);
        await expect(history.getByLabel('Measurement', { exact: true })).toHaveValue('pds');

        await page.route(telemetryRoute, (route) =>
            route.fulfill({ status: 503, contentType: 'application/json', body: '{}' }),
        );
        await refreshAfter(60000, 503);
        await expect(
            page.getByRole('tabpanel', { name: 'History', exact: true }).getByRole('alert'),
        ).toContainText('Showing the last available data');
        await expect(history.getByText('4 raw readings', { exact: true })).toBeVisible();
        await page.getByRole('tab', { name: 'Overview', exact: true }).click();
        await expect(overview.getByRole('alert')).toContainText('Showing the last available data');
        await expect(metric(/^Temperature$/)).toHaveText('100.85 °F');
        await expect(metric(/^CTS$/)).toHaveText('Closed');
        await expect(versions.locator('dd')).toHaveText(['—', '—', '—']);
        await expect(overview).toContainText('A dash does not establish an update failure.');
        await expect(overview.locator('.configuration-outcomes dd')).toHaveText(
            Array(3).fill('Unknown — no acknowledgement in the latest telemetry'),
        );
        await page.unroute(telemetryRoute);
        await addReading(39.5, 125, 11, {
            cts: null,
            firmware_version: 'v1',
            config_version: 'v0',
            prefix: 'v-family',
        });
        const prefixedResponse = await refreshAfter(60000);
        const prefixedSnapshot = await prefixedResponse.json();
        expect(prefixedSnapshot.status['Firmware version']).toBe('v1');
        expect(prefixedSnapshot.status['Config version']).toBe('v0');
        expect(prefixedSnapshot.status.Prefix).toBe('v-family');
        await expect(versions.locator('dd')).toHaveText(['v1', 'v0', 'v-family']);
        await expect(metric(/^Temperature$/)).toHaveText('103.1 °F');
        await expect(metric(/^CTS$/)).toHaveText('—');
        await expect(metric(/^CTS$/).locator('.cts-badge')).toHaveCount(0);
        await expect(overview.getByRole('alert')).toHaveCount(0);
        await page.getByRole('tab', { name: 'History', exact: true }).click();
        await expect(history.getByText('5 raw readings', { exact: true })).toBeVisible();
        await expect(from).toHaveValue(customFrom);
        await expect(to).toHaveValue(customTo);
        await expect(history.getByLabel('Measurement', { exact: true })).toHaveValue('pds');
        await history.getByRole('button', { name: 'Clear', exact: true }).click();
        await expect(ending).toHaveValue(dateValue(now + 4 * 60000));
        await expect(history.getByText('7 raw readings', { exact: true })).toBeVisible();
        await refreshAfter(60000);
        await expect(ending).toHaveValue(dateValue(now + 5 * 60000));
        await expect(history.getByText('7 raw readings', { exact: true })).toBeVisible();
        expect(
            await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1),
        ).toBe(true);

        await page.getByRole('tab', { name: 'Control', exact: true }).click();
        await page.getByRole('tab', { name: 'Overview', exact: true }).click();
        expect(refreshRequests).toHaveLength(12);
        await page.getByRole('link', { name: 'Dashboard', exact: true }).click();
        await expect(page).toHaveURL(/\/dashboard$/);
        await page.clock.fastForward(120000);
        expect(refreshRequests).toHaveLength(12);
        expect(commands).toEqual([]);
    } finally {
        for (const id of createdReadings) {
            const response = await request.delete(`/__browser-fixtures/telemetry/${id}`);
            expect(response.status()).toBe(204);
        }
    }
});
