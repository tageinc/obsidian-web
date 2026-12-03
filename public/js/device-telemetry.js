(function (root, factory) {
    const api = factory(root);
    if (typeof module === 'object' && module.exports) module.exports = api;
    root.DeviceTelemetry = api;
})(typeof window !== 'undefined' ? window : globalThis, function (root) {
    'use strict';
    const terminal = [401, 403, 404, 410, 419];
    const object = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
    function create(options) {
        const document = options.document || root.document;
        const clock = options.clock || root;
        const now = options.now || Date.now;
        const origin = options.origin || root.location.origin;
        const destination = new URL(options.url, origin);
        if (destination.origin !== origin) throw new Error('Telemetry must stay on this site.');
        let destroyed = false;
        let stopped = false;
        const sections = {};
        ['status', 'history'].forEach((name) => {
            sections[name] = {
                name,
                phase: 'idle',
                loaded: false,
                data: null,
                error: '',
                generation: 0,
                controller: null,
                next: 0,
                poll: null,
                deadline: null,
            };
        });
        function notify(section) {
            options.onChange?.(section.name, {
                phase: section.phase,
                loaded: section.loaded,
                data: section.data,
                error: section.error,
                stopped,
            });
        }
        function cancel(section) {
            section.generation++;
            clock.clearTimeout(section.poll);
            clock.clearTimeout(section.deadline);
            section.controller?.abort();
            section.controller = null;
        }
        function stop() {
            stopped = true;
            Object.values(sections).forEach((section) => {
                cancel(section);
                section.phase = 'stopped';
                section.error = 'Access changed. Refresh this page to restore access.';
                notify(section);
            });
        }
        async function request(url, signal) {
            const response = await root.fetch(url, {
                credentials: 'same-origin',
                cache: 'no-store',
                signal,
                headers: { Accept: 'application/json', 'X-Requested-With': 'XMLHttpRequest' },
            });
            if (!response.ok)
                throw Object.assign(new Error('Telemetry request failed'), {
                    status: response.status,
                });
            if (!response.headers.get('content-type')?.includes('application/json'))
                throw Object.assign(new Error('Expected JSON'), { status: 419 });
            return response.json();
        }
        function validate(name, payload) {
            if (name === 'status') {
                if (
                    !object(payload?.status) ||
                    typeof payload.status.Updated !== 'string' ||
                    !Object.prototype.hasOwnProperty.call(payload, 'latest_reading')
                )
                    throw new Error('Invalid status');
                const latest = payload.latest_reading;
                if (latest === null) {
                    if (payload.status.Updated !== 'N/A') throw new Error('Missing reading');
                } else if (
                    !object(latest) ||
                    !Number.isInteger(latest.id) ||
                    latest.id <= 0 ||
                    !Number.isFinite(latest.epoch_ms) ||
                    !Number.isFinite(Date.parse(latest.timestamp)) ||
                    payload.status.Updated === 'N/A'
                )
                    throw new Error('Invalid reading');
            } else if (
                !object(payload?.graph) ||
                !Array.isArray(payload.graph.points) ||
                payload.graph.points.some(
                    (point) =>
                        !object(point) ||
                        !Number.isInteger(point.id) ||
                        !Number.isFinite(point.epoch_ms) ||
                        !Number.isFinite(Date.parse(point.timestamp)),
                )
            )
                throw new Error('Invalid history');
        }
        function schedule(section) {
            clock.clearTimeout(section.poll);
            if (destroyed || stopped || document.hidden || section.controller) return;
            section.poll = clock.setTimeout(
                () => refresh(section),
                Math.max(0, section.next - now()),
            );
        }
        async function refresh(section) {
            if (destroyed || stopped || document.hidden || section.controller) return;
            clock.clearTimeout(section.poll);
            const generation = ++section.generation;
            const controller = new AbortController();
            section.controller = controller;
            section.phase = 'loading';
            section.error = '';
            notify(section);
            const url = new URL(destination);
            url.searchParams.set('section', section.name);
            try {
                const timeout = new Promise((_resolve, reject) => {
                    section.deadline = clock.setTimeout(() => {
                        controller.abort();
                        reject(new Error('Telemetry deadline reached'));
                    }, 60000);
                });
                const payload = await Promise.race([
                    (options.request || request)(url.href, controller.signal),
                    timeout,
                ]);
                if (destroyed || generation !== section.generation) return;
                validate(section.name, payload);
                section.data = payload;
                section.loaded = true;
                section.phase =
                    section.name === 'status'
                        ? payload.latest_reading === null
                            ? 'empty'
                            : 'success'
                        : payload.graph.points.length
                          ? 'success'
                          : 'empty';
            } catch (error) {
                if (destroyed || generation !== section.generation) return;
                if (terminal.includes(error.status)) {
                    stop();
                    if ([401, 419].includes(error.status) && root.dispatchEvent && root.CustomEvent)
                        root.dispatchEvent(
                            new root.CustomEvent('session:expired', { detail: error.status }),
                        );
                } else {
                    section.phase = 'error';
                    section.error =
                        'Could not load ' +
                        (section.name === 'status' ? 'latest reading' : 'history') +
                        (section.loaded
                            ? '. Showing the last available data.'
                            : '. No data is available yet.');
                }
            } finally {
                if (generation === section.generation && !destroyed) {
                    clock.clearTimeout(section.deadline);
                    section.controller = null;
                    section.next = now() + 60000;
                    notify(section);
                    schedule(section);
                }
            }
        }
        function visibility() {
            Object.values(sections).forEach((section) => {
                if (document.hidden) {
                    cancel(section);
                    if (section.phase === 'loading')
                        section.phase = section.loaded ? 'success' : 'idle';
                    notify(section);
                } else schedule(section);
            });
        }
        function pageHidden(event) {
            if (!event.persisted) destroy();
        }
        function pageShown(event) {
            if (event.persisted) visibility();
        }
        function destroy() {
            destroyed = true;
            Object.values(sections).forEach(cancel);
            document.removeEventListener('visibilitychange', visibility);
            root.removeEventListener?.('session:expired', stop);
            root.removeEventListener?.('pagehide', pageHidden);
            root.removeEventListener?.('pageshow', pageShown);
        }
        document.addEventListener('visibilitychange', visibility);
        root.addEventListener?.('session:expired', stop);
        root.addEventListener?.('pagehide', pageHidden);
        root.addEventListener?.('pageshow', pageShown);
        Object.values(sections).forEach((section) => {
            void refresh(section);
        });
        return {
            retry: (name) => {
                if (sections[name]) return refresh(sections[name]);
            },
            destroy,
            sections,
        };
    }
    function render(container, options) {
        const history = container.querySelector('#solar-tracker-graphs');
        const status = container.querySelector('[data-status-section]');
        let graphDispose;
        let selectedHours = 0;
        const rangeChanged = (event) => {
            const button = event.target.closest('[data-graph-hours]');
            if (button) selectedHours = Number(button.dataset.graphHours);
        };
        history.addEventListener('click', rangeChanged);
        const scalar = (value) =>
            typeof value === 'number' || typeof value === 'string' ? String(value) : '—';
        const version = (value) => {
            const text = scalar(value).trim().replace(/^v+/i, '').trim();
            return text && text !== '—' ? 'v' + text : '—';
        };
        function statusData(payload) {
            const value = payload.status;
            container.querySelectorAll('[data-telemetry-key]').forEach((element) => {
                const key = element.dataset.telemetryKey;
                const reading = value.Updated !== 'N/A' ? value[key] : null;
                element.textContent =
                    key === 'Firmware version' || key === 'Config version'
                        ? version(reading)
                        : scalar(reading);
            });
            const stamp = container.querySelector('[data-reading-time]');
            stamp.textContent =
                payload.latest_reading === null ? 'No telemetry received yet' : value.Updated;
            const cts = container.querySelector('[data-cts-reading]');
            cts.textContent = scalar(value['CTS state'] ?? value.CTS);
            cts.className =
                value['CTS state'] === 'Open'
                    ? 'cts-badge cts-badge--open'
                    : value['CTS state'] === 'Closed'
                      ? 'cts-badge cts-badge--closed'
                      : '';
            container.querySelectorAll('[data-ota-stage]').forEach((element) => {
                const identity = value['Configuration OTA']?.[element.dataset.otaStage];
                element.textContent = identity
                    ? version(identity.version) +
                      ' · ' +
                      identity.prefix +
                      ' · release ' +
                      identity.release_id
                    : 'Unknown — no acknowledgement in the latest telemetry';
            });
            container.querySelector('[data-software-missing]').hidden =
                value['Firmware version'] !== null && value['Config version'] !== null;
            const ota = container.querySelector('[data-ota-outcome]');
            ota.textContent = value['Configuration OTA']?.status || '';
            if (value['Configuration OTA']?.error)
                ota.textContent += ' · ' + value['Configuration OTA'].error;
        }
        const engine = create({
            ...options,
            onChange(name, state) {
                const section = name === 'status' ? status : history;
                section.setAttribute('aria-busy', String(state.phase === 'loading'));
                const loading = section.querySelector('[data-section-loading]');
                loading.hidden = state.phase !== 'loading';
                const error = section.querySelector('[data-section-error]');
                error.hidden = !state.error;
                error.querySelector('p').textContent = state.error;
                error.querySelector('button').hidden = state.stopped;
                error.querySelector('button').disabled = state.phase === 'loading';
                if (state.loaded && ['success', 'empty'].includes(state.phase)) {
                    if (name === 'status') statusData(state.data);
                    else {
                        history.querySelector('[data-history-content]').hidden = false;
                        graphDispose = root.SolarTrackerGraph.render(
                            history,
                            state.data.graph.points,
                        );
                        history
                            .querySelector('[data-graph-hours="' + selectedHours + '"]')
                            ?.click();
                    }
                }
            },
        });
        const retryStatus = () => engine.retry('status');
        const retryHistory = () => engine.retry('history');
        status.querySelector('[data-section-retry]').addEventListener('click', retryStatus);
        history.querySelector('[data-section-retry]').addEventListener('click', retryHistory);
        return function dispose() {
            engine.destroy();
            graphDispose?.();
            history.removeEventListener('click', rangeChanged);
            status.querySelector('[data-section-retry]').removeEventListener('click', retryStatus);
            history
                .querySelector('[data-section-retry]')
                .removeEventListener('click', retryHistory);
        };
    }
    return { create, render };
});
