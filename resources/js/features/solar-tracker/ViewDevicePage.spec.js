import { mount, flushPromises } from '@vue/test-utils';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import ViewDevicePage from './ViewDevicePage.vue';
import HistoryCharts from './HistoryCharts.vue';
import { requestJson } from '../../shared/api/client';
vi.mock('../../shared/api/client', () => ({ requestJson: vi.fn() }));
vi.mock('chart.js/auto', () => ({
    default: vi.fn(function () {
        this.destroy = vi.fn();
    }),
}));
const props = {
    device: {
        name: 'Test tracker',
        serial: 'TEST-1',
        details: { Hardware: 'Solar Tracker', SKU: 'TEST', Address: '1 Test Street' },
    },
    status: {
        State: 'online',
        Updated: 'Sep 20, 2026, 12:00 PM PDT',
        'Temperature (°C)': 24,
        'Motor Speed': 0,
        'Firmware version': '001.020',
        'Config version': '0',
        Prefix: '00202501220008',
        CTS: 0,
        PS1: 10,
    },
    remote: { mode: 0, motor_speed: 0 },
    points: [],
    links: { dashboard: '/dashboard', edit: '/edit-device/1', remote: '/update-solar-tracker' },
    csrfToken: 'test-only',
};
beforeEach(() => vi.clearAllMocks());
afterEach(() => {
    document.body.innerHTML = '';
    vi.useRealTimers();
});
it('opens on the summary and exposes each section through accessible keyboard tabs without sending commands', async () => {
    const wrapper = mount(ViewDevicePage, { props, attachTo: document.body });
    expect(wrapper.get('#device-panel-overview').isVisible()).toBe(true);
    expect(wrapper.get('#device-panel-control').isVisible()).toBe(false);
    expect(wrapper.findComponent(HistoryCharts).props('active')).toBe(false);
    await wrapper.get('#device-tab-overview').trigger('keydown', { key: 'ArrowRight' });
    expect(wrapper.get('#device-panel-history').isVisible()).toBe(true);
    expect(wrapper.get('#device-tab-history').attributes('aria-selected')).toBe('true');
    await wrapper.get('#device-tab-history').trigger('keydown', { key: 'End' });
    await flushPromises();
    expect(wrapper.get('#device-tab-control').attributes('aria-selected')).toBe('true');
    expect(wrapper.get('#device-panel-control').isVisible()).toBe(true);
    expect(document.activeElement).toBe(wrapper.get('#device-tab-control').element);
    expect(requestJson).not.toHaveBeenCalled();
    wrapper.unmount();
});
it('retains confirmed control state across sections and updates the overview only after a successful save', async () => {
    requestJson.mockResolvedValue({ success: true, mode: 1, motor_speed: 0 });
    const wrapper = mount(ViewDevicePage, { props });
    const control = wrapper.get('#remote-mode').element;
    await wrapper.get('#device-tab-control').trigger('click');
    await wrapper.get('#remote-mode').setValue(true);
    await flushPromises();
    await wrapper.get('#device-tab-overview').trigger('click');
    expect(wrapper.get('.device-metrics').text()).toContain('Remote control');
    await wrapper.get('#device-tab-control').trigger('click');
    expect(wrapper.get('#remote-mode').element).toBe(control);
    expect(wrapper.get('#remote-mode').element.checked).toBe(true);
    expect(requestJson).toHaveBeenCalledTimes(1);
    wrapper.unmount();
});
it('moves focus into History when the overview shortcut hides its source button', async () => {
    const wrapper = mount(ViewDevicePage, { props, attachTo: document.body });
    const shortcut = wrapper.get('#device-panel-overview button');
    shortcut.element.focus();
    await shortcut.trigger('click');
    expect(document.activeElement).toBe(wrapper.get('#device-panel-history').element);
    expect(wrapper.get('#device-tab-history').attributes('aria-selected')).toBe('true');
    expect(requestJson).not.toHaveBeenCalled();
    wrapper.unmount();
});
it('shows missing telemetry explicitly instead of presenting placeholder zero readings', () => {
    const wrapper = mount(ViewDevicePage, {
        props: {
            ...props,
            status: { State: 0, Updated: 'N/A', 'Temperature (°C)': 0, 'Motor Speed': 0 },
        },
    });
    expect(wrapper.text()).toContain('No telemetry received yet');
    expect(wrapper.get('.device-metrics').text()).not.toContain('0');
    expect(wrapper.findAll('.device-software-versions dd').map((value) => value.text())).toEqual([
        '—',
        '—',
        '—',
    ]);
    wrapper.unmount();
});
it.each([false, true])(
    'prefixes reported software versions without losing leading zeros (embedded=%s)',
    (embedded) => {
        const wrapper = mount(ViewDevicePage, { props: { ...props, embedded } });
        expect(wrapper.get('.device-metrics').text()).toContain('Software versions');
        expect(
            wrapper.findAll('.device-software-versions dd').map((value) => value.text()),
        ).toEqual(['v001.020', 'v0', '00202501220008']);
        wrapper.unmount();
    },
);
it.each([
    [1, 0, ['v1', 'v0']],
    ['1', '0', ['v1', 'v0']],
    ['v1', 'v0', ['v1', 'v0']],
    ['V1', 'vv0', ['v1', 'v0']],
    [' v1 ', ' V0 ', ['v1', 'v0']],
    ['', ' ', ['—', '—']],
    ['v', 'V', ['—', '—']],
    ['—', '—', ['—', '—']],
])('formats firmware %j and configuration %j only for display', (firmware, config, expected) => {
    const status = {
        ...props.status,
        'Firmware version': firmware,
        'Config version': config,
    };
    const originalStatus = { ...status };
    const wrapper = mount(ViewDevicePage, { props: { ...props, status } });
    expect(wrapper.findAll('.device-software-versions dt').map((label) => label.text())).toEqual([
        'Firmware',
        'Configuration',
        'Prefix',
    ]);
    expect(wrapper.findAll('.device-software-versions dd').map((value) => value.text())).toEqual([
        ...expected,
        '00202501220008',
    ]);
    expect(status).toEqual(originalStatus);
    expect(wrapper.get('.device-metrics > div:nth-child(3) dd').text()).toBe('0');
    expect(wrapper.get('.device-metrics').text()).toContain('75.2 °F');
    expect(wrapper.findAll('.device-sensors dd')[0].text()).toBe('10');
    expect(requestJson).not.toHaveBeenCalled();
    wrapper.unmount();
});
it.each([
    ['00202501220008', '00202501220008'],
    ['v-family', 'v-family'],
    [0, '0'],
    [null, '—'],
    [undefined, '—'],
])('displays the reported prefix %j without version formatting', (prefix, expected) => {
    const status = { ...props.status, Prefix: prefix };
    const wrapper = mount(ViewDevicePage, { props: { ...props, status } });
    expect(wrapper.get('.device-software-prefix dt').text()).toBe('Prefix');
    expect(wrapper.get('.device-software-prefix dd').text()).toBe(expected);
    expect(status.Prefix).toBe(prefix);
    expect(requestJson).not.toHaveBeenCalled();
    wrapper.unmount();
});
it('shows missing software identifiers even when other telemetry is present', () => {
    const wrapper = mount(ViewDevicePage, {
        props: {
            ...props,
            status: {
                ...props.status,
                'Firmware version': null,
                'Config version': undefined,
                Prefix: null,
            },
        },
    });
    expect(wrapper.findAll('.device-software-versions dd').map((value) => value.text())).toEqual([
        '—',
        '—',
        '—',
    ]);
    wrapper.unmount();
});
it.each([false, true])('shows Fahrenheit and the CTS state (embedded=%s)', (embedded) => {
    const wrapper = mount(ViewDevicePage, { props: { ...props, embedded } });
    expect(wrapper.get('.device-metrics').text()).toContain('75.2 °F');
    expect(wrapper.get('.cts-badge-open').text()).toBe('Open');
    expect(wrapper.findAll('.device-sensors dd')[0].text()).toBe('10');
    wrapper.unmount();
});
it.each([0, '0', 1, '1', null, 2])('only labels known CTS readings: %s', (value) => {
    const wrapper = mount(ViewDevicePage, {
        props: { ...props, status: { ...props.status, CTS: value } },
    });
    if (value === 0 || value === '0') {
        expect(wrapper.get('.cts-badge-open').text()).toBe('Open');
    } else if (value === 1 || value === '1') {
        expect(wrapper.get('.cts-badge-closed').text()).toBe('Closed');
    } else {
        expect(wrapper.find('.cts-badge').exists()).toBe(false);
        expect(wrapper.findAll('.device-sensors dd').at(-1).text()).toBe(
            value === null ? '—' : '2',
        );
    }
    wrapper.unmount();
});
it('preserves missing Fahrenheit readings supplied by the API', () => {
    const wrapper = mount(ViewDevicePage, {
        props: {
            ...props,
            status: { ...props.status, 'Temperature (°C)': 0, 'Temperature (°F)': null },
        },
    });
    expect(wrapper.get('.device-metrics').text()).not.toContain('32');
    expect(wrapper.get('.device-metrics').text()).not.toContain('°F');
    wrapper.unmount();
});
it('embeds device details without page navigation without a standalone edit link', async () => {
    const wrapper = mount(ViewDevicePage, { props: { ...props, embedded: true } });
    expect(wrapper.find('h1').exists()).toBe(false);
    expect(wrapper.find('nav[aria-label="Breadcrumb"]').exists()).toBe(false);
    expect(wrapper.get('.device-heading').text()).toContain('Solar tracker');
    expect(wrapper.get('.device-heading').text()).toContain('TEST-1');
    expect(wrapper.get('#sensors-title').element.tagName).toBe('H3');
    expect(wrapper.find('a[href="/edit-device/1"]').exists()).toBe(false);
    expect(wrapper.find('.device-heading button').exists()).toBe(false);
    expect(requestJson).not.toHaveBeenCalled();
    await wrapper.get('#device-tab-history').trigger('click');
    expect(wrapper.findComponent(HistoryCharts).props('active')).toBe(true);
    wrapper.unmount();
});

it('keeps standalone navigation and hides editing when the server supplies no edit link', () => {
    const wrapper = mount(ViewDevicePage, { props });
    expect(wrapper.get('h1').text()).toBe('Test tracker');
    expect(wrapper.get('nav[aria-label="Breadcrumb"] a').attributes('href')).toBe('/dashboard');
    expect(wrapper.find('.device-heading a').exists()).toBe(false);
    wrapper.unmount();
    const readOnly = mount(ViewDevicePage, {
        props: { ...props, embedded: true, links: { ...props.links, edit: null } },
    });
    expect(readOnly.find('.device-heading button').exists()).toBe(false);
    readOnly.unmount();
});

it('provides inline device fields without a dedicated edit link or editable status', () => {
    const wrapper = mount(ViewDevicePage, {
        props: {
            ...props,
            links: { ...props.links, update: '/devices/1' },
            values: { name: 'Tracker', serial_no: 'TEST-1', sku: 'SP1' },
        },
    });
    expect(wrapper.findAllComponents({ name: 'InlineDeviceField' })).toHaveLength(11);
    expect(wrapper.find('[aria-label="Edit Serial number"]').exists()).toBe(false);
    expect(wrapper.find('[aria-label="Edit status"]').exists()).toBe(false);
    expect(wrapper.find('[aria-label="Edit state"]').exists()).toBe(false);
    expect(wrapper.find('a[href="/edit-device/1"]').exists()).toBe(false);
    wrapper.unmount();
});

it('shows only Inactivate in the vertical page menu', async () => {
    const wrapper = mount(ViewDevicePage, {
        attachTo: document.body,
        props: {
            ...props,
            editing: { id: 1, url: '/edit-device/1' },
            links: { ...props.links, retire: '/retire-device/1' },
        },
        global: { stubs: { teleport: true } },
    });
    const trigger = wrapper.get('.device-page-actions button');
    expect(trigger.text()).toBe('⋮');
    await trigger.trigger('click');
    await flushPromises();
    expect(wrapper.find('a[href="/edit-device/1"]').exists()).toBe(false);
    expect(wrapper.get('button[aria-label="Inactivate Test tracker"]').text()).toBe('Inactivate');
    wrapper.unmount();
});

it.each([false, true])(
    'refreshes independent overview and history without changing the chosen metric, header edits, or remote controls (embedded=%s)',
    async (embedded) => {
        vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
        vi.setSystemTime(new Date('2026-09-25T18:00:00Z'));
        const originalPoint = {
            id: 1,
            epoch_ms: Date.now(),
            timestamp: new Date().toISOString(),
            temp: 24,
            pds: 2,
        };
        requestJson.mockImplementation((url) =>
            Promise.resolve(
                url.endsWith('status')
                    ? {
                          status: props.status,
                          latest_reading: {
                              id: 1,
                              epoch_ms: Date.now(),
                              timestamp: new Date().toISOString(),
                          },
                      }
                    : { graph: { points: [originalPoint] } },
            ),
        );
        const wrapper = mount(ViewDevicePage, {
            props: {
                ...props,
                embedded,
                points: [originalPoint],
                links: { ...props.links, telemetry: '/devices/1/telemetry', update: '/devices/1' },
                values: { name: 'Tracker', serial_no: 'TEST-1', sku: 'SP1' },
            },
        });
        const field = wrapper
            .findAllComponents({ name: 'InlineDeviceField' })
            .find((field) => field.props('field') === 'sku');
        field.vm.$emit('saved', { sku: 'SP2' });
        await wrapper.get('#device-tab-history').trigger('click');
        await wrapper.get('#history-metric').setValue('pds');
        const remoteInput = wrapper.get('#remote-mode').element;
        const update = {
            status: {
                ...props.status,
                Updated: 'Sep 25, 2026, 11:01 AM PDT',
                'Temperature (°C)': 31,
                'Firmware version': '001.021',
                'Config version': '003.004',
                Prefix: 'v-family',
                CTS: 1,
                PS1: 99,
            },
            graph: {
                points: [
                    originalPoint,
                    {
                        id: 2,
                        epoch_ms: Date.now() + 60000,
                        timestamp: new Date(Date.now() + 60000).toISOString(),
                        temp: 31,
                        pds: 7,
                    },
                ],
            },
            latest_reading: {
                id: 2,
                epoch_ms: Date.now() + 60000,
                timestamp: new Date(Date.now() + 60000).toISOString(),
            },
        };
        requestJson.mockImplementation((url) =>
            Promise.resolve(
                url.endsWith('status')
                    ? { status: update.status, latest_reading: update.latest_reading }
                    : { graph: update.graph },
            ),
        );
        await vi.advanceTimersByTimeAsync(60000);
        await flushPromises();
        expect(wrapper.get('.device-metrics').text()).toContain('87.8 °F');
        expect(wrapper.get('.cts-badge-closed').text()).toBe('Closed');
        expect(
            wrapper.findAll('.device-software-versions dd').map((value) => value.text()),
        ).toEqual(['v001.021', 'v003.004', 'v-family']);
        expect(wrapper.get('.device-sensors').text()).toContain('99');
        expect(wrapper.get('.reading-time').text()).toContain('11:01 AM PDT');
        expect(wrapper.get('.plot-heading').text()).toContain('2 raw readings');
        expect(wrapper.get('#history-metric').element.value).toBe('pds');
        expect(wrapper.get('#history-ending').element.value).toBe('2026-09-25T11:01');
        expect(wrapper.get('.device-header-details').text()).toContain('SP2');
        expect(wrapper.get('#remote-mode').element).toBe(remoteInput);
        expect(remoteInput.checked).toBe(false);
        expect(requestJson).toHaveBeenCalledTimes(4);
        expect(requestJson.mock.calls.slice(-2).map(([url]) => url)).toEqual([
            '/devices/1/telemetry?section=status',
            '/devices/1/telemetry?section=history',
        ]);
        wrapper.unmount();
    },
);

it('shows distinct reported stages when persistence fails and leaves legacy acknowledgements unknown', () => {
    const identity = { release_id: 'release-new', prefix: 'TEST', version: '2', schema_version: 1 };
    const wrapper = mount(ViewDevicePage, {
        props: {
            ...props,
            status: {
                ...props.status,
                'Configuration OTA': {
                    downloaded: identity,
                    applied: identity,
                    persisted: { ...identity, release_id: 'release-old', version: '1' },
                    status: 'persistence_failed',
                    error: 'storage:write failed',
                },
            },
        },
    });
    expect(wrapper.findAll('.configuration-outcomes dd').map((row) => row.text())).toEqual([
        'v2 · TEST · release release-new',
        'v2 · TEST · release release-new',
        'v1 · TEST · release release-old',
    ]);
    expect(wrapper.text()).toContain('persistence_failed');
    expect(wrapper.text()).toContain('storage:write failed');
    wrapper.unmount();
    const legacy = mount(ViewDevicePage, { props });
    expect(
        legacy
            .findAll('.configuration-outcomes dd')
            .every((row) => row.text().startsWith('Unknown')),
    ).toBe(true);
    legacy.unmount();
});

it.each([false, true])(
    'renders latest status before history and retries only failed history (embedded=%s)',
    async (embedded) => {
        let rejectHistory;
        const pending = new Promise((_resolve, reject) => {
            rejectHistory = reject;
        });
        const latest = { id: 8, epoch_ms: 1796248800000, timestamp: '2026-12-02T14:00:00-08:00' };
        requestJson.mockImplementation((url) =>
            url.endsWith('status')
                ? Promise.resolve({
                      status: { ...props.status, Updated: 'Latest now' },
                      latest_reading: latest,
                  })
                : pending,
        );
        const wrapper = mount(ViewDevicePage, {
            props: {
                ...props,
                embedded,
                telemetryLoaded: false,
                links: { ...props.links, telemetry: '/devices/1/telemetry' },
            },
        });
        expect(wrapper.text()).not.toContain('No telemetry received yet');
        expect(wrapper.findComponent(HistoryCharts).exists()).toBe(false);
        await flushPromises();
        expect(wrapper.get('.reading-time').text()).toContain('Latest now');
        const remote = wrapper.get('#remote-mode').element;
        await wrapper.get('#device-tab-history').trigger('click');
        expect(wrapper.get('#device-panel-history').text()).toContain('Loading history');
        rejectHistory(new Error('history unavailable'));
        await flushPromises();
        expect(wrapper.get('#device-panel-history [role="alert"]').text()).toContain(
            'Could not load history',
        );
        expect(wrapper.get('.reading-time').text()).toContain('Latest now');
        expect(wrapper.text()).not.toContain('No telemetry was recorded');
        requestJson.mockResolvedValue({ graph: { points: [] } });
        await wrapper.get('#device-panel-history [role="alert"] button').trigger('click');
        await flushPromises();
        expect(wrapper.findComponent(HistoryCharts).exists()).toBe(true);
        expect(wrapper.findComponent(HistoryCharts).props('points')).toEqual([]);
        expect(wrapper.get('#remote-mode').element).toBe(remote);
        expect(requestJson.mock.calls.map(([url]) => url)).toEqual([
            '/devices/1/telemetry?section=status',
            '/devices/1/telemetry?section=history',
            '/devices/1/telemetry?section=history',
        ]);
        wrapper.unmount();
    },
);
