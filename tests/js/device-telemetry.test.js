const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const { JSDOM } = require('jsdom');
const telemetry = require('../../public/js/device-telemetry.js');
const statusFixture = (id) => ({
    status: {
        Updated: 'Reading ' + id,
        PS1: id,
        CTS: 0,
        'CTS state': 'Open',
        'Temperature (°F)': 68,
        'Firmware version': '001.020',
        'Config version': '0',
        Prefix: '002',
        'Configuration OTA': {},
    },
    latest_reading: { id, epoch_ms: 1796248800000, timestamp: '2026-12-02T14:00:00-08:00' },
});
const historyFixture = (id) => ({
    graph: {
        points: [{ id, epoch_ms: 1796248800000, timestamp: '2026-12-02T14:00:00-08:00', temp: 20 }],
    },
});
const pending = () => {
    let resolve, reject;
    const promise = new Promise((yes, no) => {
        resolve = yes;
        reject = no;
    });
    return { promise, resolve, reject };
};
async function settle() {
    for (let i = 0; i < 12; i++) await Promise.resolve();
}
function clock() {
    let now = 0,
        id = 0;
    const timers = new Map();
    return {
        now: () => now,
        setTimeout(fn, ms) {
            timers.set(++id, { fn, due: now + ms });
            return id;
        },
        clearTimeout(key) {
            timers.delete(key);
        },
        async tick(ms) {
            const end = now + ms;
            for (;;) {
                const next = [...timers.entries()]
                    .filter(([, t]) => t.due <= end)
                    .sort((a, b) => a[1].due - b[1].due)[0];
                if (!next) break;
                now = next[1].due;
                timers.delete(next[0]);
                next[1].fn();
                await settle();
            }
            now = end;
            await settle();
        },
    };
}
function setup(request) {
    const document = new EventTarget();
    document.hidden = false;
    const time = clock(),
        calls = [],
        changes = [];
    const engine = telemetry.create({
        url: '/devices/1/telemetry',
        origin: 'http://127.0.0.1:8127',
        document,
        clock: time,
        now: time.now,
        request: (url, signal) => {
            calls.push({ url, signal, start: time.now() });
            return request(url, signal);
        },
        onChange: (name, state) => changes.push({ name, ...state }),
    });
    return { engine, time, calls, changes, document };
}
(async () => {
    let cases = 0;
    // Application-owned virtual deadlines, not measured native fetch latency.
    {
        const h = pending();
        const f = setup((url) =>
            url.endsWith('status') ? Promise.resolve(statusFixture(2)) : h.promise,
        );
        await settle();
        assert.equal(f.calls.length, 2);
        assert.notEqual(f.calls[0].signal, f.calls[1].signal);
        assert.equal(f.engine.sections.status.data.latest_reading.id, 2);
        await f.time.tick(59999);
        assert.equal(f.engine.sections.history.phase, 'loading');
        await f.time.tick(1);
        assert.equal(f.engine.sections.history.phase, 'error');
        assert.equal(f.calls[1].signal.aborted, true);
        assert.equal(f.engine.sections.status.data.status.PS1, 2);
        h.resolve(historyFixture(99));
        await settle();
        assert.equal(f.engine.sections.history.data, null);
        f.engine.destroy();
        cases++;
    }
    {
        let attempts = 0;
        const f = setup((url) =>
            url.endsWith('status')
                ? Promise.resolve(statusFixture(3))
                : ++attempts === 1
                  ? Promise.reject(new Error('immediate fault'))
                  : pending().promise,
        );
        await settle();
        await f.time.tick(5000);
        void f.engine.retry('history');
        assert.equal(f.calls.length, 3);
        assert.notEqual(f.calls[1].signal, f.calls[2].signal);
        await f.time.tick(59999);
        assert.equal(f.engine.sections.history.phase, 'loading');
        await f.time.tick(1);
        assert.equal(f.engine.sections.history.phase, 'error');
        assert.equal(f.calls[2].signal.aborted, true);
        assert.equal(f.engine.sections.status.data.status.PS1, 3);
        f.engine.destroy();
        cases++;
    }
    {
        let fail = false;
        const f = setup((url) =>
            fail
                ? Promise.reject(new Error('offline'))
                : Promise.resolve(url.endsWith('status') ? statusFixture(4) : historyFixture(4)),
        );
        await settle();
        fail = true;
        await f.engine.retry('status');
        assert.equal(f.engine.sections.status.phase, 'error');
        assert.equal(f.engine.sections.status.data.status.PS1, 4);
        assert.equal(f.engine.sections.history.phase, 'success');
        assert.match(f.engine.sections.status.error, /last available/);
        f.engine.destroy();
        cases++;
    }
    {
        let empty = false;
        const f = setup((url) =>
            Promise.resolve(
                url.endsWith('history')
                    ? historyFixture(1)
                    : empty
                      ? { status: { Updated: 'N/A', PS1: null }, latest_reading: null }
                      : statusFixture(5),
            ),
        );
        await settle();
        empty = true;
        await f.engine.retry('status');
        assert.equal(f.engine.sections.status.phase, 'empty');
        assert.equal(f.engine.sections.status.data.latest_reading, null);
        assert.equal(f.engine.sections.history.data.graph.points[0].id, 1);
        f.engine.destroy();
        cases++;
    }
    for (const malformed of ['status', 'history']) {
        const f = setup((url) =>
            Promise.resolve(
                url.endsWith(malformed)
                    ? {}
                    : url.endsWith('status')
                      ? statusFixture(6)
                      : historyFixture(6),
            ),
        );
        await settle();
        assert.equal(f.engine.sections[malformed].phase, 'error');
        assert.equal(f.engine.sections[malformed].loaded, false);
        assert.equal(
            f.engine.sections[malformed === 'status' ? 'history' : 'status'].phase,
            'success',
        );
        f.engine.destroy();
        cases++;
    }
    for (const code of [401, 403, 404, 410, 419]) {
        const f = setup(() => Promise.reject({ status: code }));
        await settle();
        assert.equal(f.engine.sections.status.phase, 'stopped');
        assert.equal(f.engine.sections.history.phase, 'stopped');
        await f.engine.retry('status');
        await f.time.tick(180000);
        assert.equal(f.calls.length, 2);
        f.engine.destroy();
        cases++;
    }
    {
        const late = [pending(), pending()];
        const f = setup((url) => late[url.endsWith('status') ? 0 : 1].promise);
        f.document.hidden = true;
        f.document.dispatchEvent(new Event('visibilitychange'));
        assert.ok(f.calls.every((c) => c.signal.aborted));
        late[0].resolve(statusFixture(99));
        late[1].resolve(historyFixture(99));
        await settle();
        assert.equal(f.engine.sections.status.loaded, false);
        await f.time.tick(120000);
        assert.equal(f.calls.length, 2);
        f.document.hidden = false;
        f.document.dispatchEvent(new Event('visibilitychange'));
        await f.time.tick(0);
        assert.equal(f.calls.length, 4);
        f.engine.destroy();
        cases++;
    }
    {
        const f = setup(() => pending().promise);
        f.engine.destroy();
        assert.ok(f.calls.every((c) => c.signal.aborted));
        await f.time.tick(180000);
        assert.equal(f.calls.length, 2);
        cases++;
    }
    assert.throws(
        () =>
            telemetry.create({
                url: 'https://untrusted.invalid/read',
                origin: 'http://127.0.0.1:8127',
            }),
        /stay on this site/,
    );
    cases++;
    {
        const dom = new JSDOM(
            '<main id="fixture"><section data-status-section><p data-section-loading></p><div data-section-error hidden><p></p><button data-section-retry>Retry latest reading</button></div><span data-telemetry-key="PS1"></span><span data-reading-time></span><span data-cts-reading></span></section><span data-software-missing></span><span data-ota-outcome></span><input id="remote" value="confirmed"><section id="solar-tracker-graphs"><p data-section-loading></p><div data-section-error hidden><p></p><button data-section-retry>Retry history</button></div><div data-history-content hidden></div><button data-graph-hours="0"></button><button data-graph-hours="12"></button></section></main>',
            { url: 'http://127.0.0.1:8127', pretendToBeVisual: true },
        );
        const h = pending(),
            renderCalls = [];
        dom.window.SolarTrackerGraph = {
            render: (_node, points) => {
                renderCalls.push(points);
                return () => {};
            },
        };
        vm.runInNewContext(
            fs.readFileSync(require.resolve('../../public/js/device-telemetry.js'), 'utf8'),
            { window: dom.window, URL, AbortController },
        );
        const time = clock(),
            requests = [],
            root = dom.window.document.getElementById('fixture');
        let retry = false;
        const remote = root.querySelector('#remote');
        const dispose = dom.window.DeviceTelemetry.render(root, {
            clock: time,
            now: time.now,
            request: (url) => {
                requests.push(url);
                return url.endsWith('status')
                    ? Promise.resolve(statusFixture(7))
                    : retry
                      ? Promise.resolve(historyFixture(7))
                      : h.promise;
            },
        });
        await settle();
        assert.equal(root.querySelector('[data-reading-time]').textContent, 'Reading 7');
        assert.equal(renderCalls.length, 0);
        h.reject(new Error('history failed'));
        await settle();
        assert.equal(
            root.querySelector('#solar-tracker-graphs [data-section-error]').hidden,
            false,
        );
        assert.equal(root.querySelector('[data-history-content]').hidden, true);
        retry = true;
        root.querySelector('#solar-tracker-graphs [data-section-retry]').click();
        await settle();
        assert.equal(renderCalls.length, 1);
        assert.equal(requests.filter((url) => url.endsWith('status')).length, 1);
        assert.equal(requests.filter((url) => url.endsWith('history')).length, 2);
        dom.window.dispatchEvent(new dom.window.Event('obsidian:theme-changed'));
        assert.equal(requests.length, 3);
        assert.equal(root.querySelector('#remote'), remote);
        assert.equal(remote.value, 'confirmed');
        dispose();
        dom.window.close();
        cases++;
    }
    // TC0068 v2 preserves each of the five legacy sensor presentation outcomes after status settlement.
    for (const scenario of [
        {
            label: 'converted/open',
            fahrenheit: 79.0043,
            cts: 0,
            state: 'Open',
            text: '79.0043 °F',
            badge: 'cts-badge--open',
        },
        {
            label: 'zero/closed',
            fahrenheit: 32,
            cts: '1',
            state: 'Closed',
            text: '32 °F',
            badge: 'cts-badge--closed',
        },
        {
            label: 'missing-valued reading',
            fahrenheit: null,
            cts: null,
            state: null,
            text: '— °F',
            badge: null,
        },
        {
            label: 'no reading',
            fahrenheit: null,
            cts: null,
            state: null,
            text: '— °F',
            badge: null,
            empty: true,
        },
        {
            label: 'malformed temperature/unknown CTS',
            fahrenheit: null,
            cts: 2,
            state: null,
            text: '— °F',
            badge: null,
        },
    ]) {
        const dom = new JSDOM(
            '<main id="fixture"><section data-status-section><p data-section-loading>Loading latest reading…</p><div data-section-error hidden><p></p><button data-section-retry>Retry latest reading</button></div><p>Temperature: <span data-telemetry-key="Temperature (°F)">—</span> °F</p><span data-reading-time>Loading latest reading…</span><span data-cts-reading>—</span></section><span data-software-missing></span><span data-ota-outcome></span><section id="solar-tracker-graphs"><p data-section-loading></p><div data-section-error hidden><p></p><button data-section-retry>Retry history</button></div><div data-history-content hidden></div><button data-graph-hours="0"></button></section></main>',
            {
                url: 'http://127.0.0.1:8127',
                pretendToBeVisual: true,
            },
        );
        dom.window.SolarTrackerGraph = { render: () => () => {} };
        vm.runInNewContext(
            fs.readFileSync(require.resolve('../../public/js/device-telemetry.js'), 'utf8'),
            { window: dom.window, URL, AbortController },
        );
        const payload = statusFixture(8);
        payload.status['Temperature (°F)'] = scenario.fahrenheit;
        payload.status.CTS = scenario.cts;
        payload.status['CTS state'] = scenario.state;
        if (scenario.empty) {
            payload.status.Updated = 'N/A';
            payload.latest_reading = null;
        }
        const original = JSON.stringify(payload),
            time = clock();
        const root = dom.window.document.getElementById('fixture');
        const dispose = dom.window.DeviceTelemetry.render(root, {
            clock: time,
            now: time.now,
            request: (url) =>
                Promise.resolve(url.endsWith('status') ? payload : { graph: { points: [] } }),
        });
        assert.match(
            root.querySelector('[data-reading-time]').textContent,
            /Loading/,
            scenario.label,
        );
        await settle();
        assert.ok(root.textContent.includes(scenario.text), scenario.label);
        assert.ok(!root.textContent.includes('°C'), scenario.label);
        const cts = root.querySelector('[data-cts-reading]');
        assert.equal(
            cts.textContent,
            scenario.state ?? (scenario.cts === null ? '—' : String(scenario.cts)),
            scenario.label,
        );
        if (scenario.badge) assert.ok(cts.classList.contains(scenario.badge), scenario.label);
        else {
            assert.equal(cts.classList.contains('cts-badge--open'), false, scenario.label);
            assert.equal(cts.classList.contains('cts-badge--closed'), false, scenario.label);
            assert.equal(root.textContent.includes('32 °F'), false, scenario.label);
        }
        assert.equal(
            root.querySelector('[data-reading-time]').textContent,
            scenario.empty ? 'No telemetry received yet' : 'Reading 8',
            scenario.label,
        );
        assert.equal(JSON.stringify(payload), original, scenario.label);
        dispose();
        dom.window.close();
        cases++;
    }
    console.log(
        'PASS: ' +
            cases +
            ' fallback lifecycle/deadline/isolation/DOM cases (virtual timers and transport stubs; not native latency).',
    );
})().catch((error) => {
    console.error(error);
    process.exitCode = 1;
});
