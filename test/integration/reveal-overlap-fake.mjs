function isReveal(expression) {
  return (
    typeof expression === 'string' &&
    expression.includes('f.hidden = false') &&
    expression.includes('return performance.now()')
  );
}

function isHide(expression) {
  return typeof expression === 'string' && expression.includes('f.hidden = true');
}

export function harness({ race, events = [] }) {
  let raceIndex = 0;
  let chain = Promise.resolve();
  let resolveCapture;
  let attempt = 0;
  let afterClick = false;
  const base = () => attempt * 1000;
  const client = {
    send: (method) => {
      if (method === 'Page.captureScreenshot') {
        if (afterClick) {
          afterClick = false;
          return Promise.resolve({ data: 'rehidden-shot' });
        }
        if (raceIndex < race.length) {
          const step = race[raceIndex++];
          attempt = raceIndex;
          events.push(`capture-started-${raceIndex}`);
          return new Promise((resolve, reject) => {
            resolveCapture = { resolve, reject, step, n: raceIndex };
          });
        }
        return Promise.resolve({ data: 'rehidden-shot' });
      }
      if (typeof method === 'string' && method.startsWith('Input.')) {
        afterClick = true;
        return Promise.reject(new Error('slicc: refused: input while shown'));
      }
      return Promise.reject(new Error('slicc: refused: input while shown'));
    },
  };
  const reader = {
    send: (method, params) => {
      if (method === 'Runtime.evaluate' && params.expression === 'performance.now()') {
        const pending = resolveCapture;
        if (pending?.settling) {
          pending.settling = false;
          return Promise.resolve({ result: { value: pending.settledAt } });
        }
        return Promise.resolve({ result: { value: base() + 10 } });
      }
      const run = async () => {
        if (method === 'Page.bringToFront') return {};
        if (method !== 'Runtime.evaluate') return {};
        const expression = params.expression;
        if (isReveal(expression)) {
          const pending = resolveCapture;
          const n = attempt;
          events.push(`reveal-applied-${n}`);
          if (pending?.step.mode === 'unknown') {
            events.push(`capture-completed-with-visible-frame-${n}`);
            pending.settledAt = base() + 40;
            pending.settling = true;
            if (pending.step.refuse) pending.reject(new Error(pending.step.refuse));
            else pending.resolve({ data: pending.step.data ?? 'visible-extension-pixels' });
            await Promise.resolve();
            await Promise.resolve();
            await Promise.resolve();
            events.push(`reveal-acknowledged-${n}`);
            return { result: { value: base() + 30 } };
          }
          if (pending?.step.mode === 'after') {
            events.push(`capture-completed-before-reveal-${n}`);
            pending.settledAt = base() + 20;
            pending.settling = true;
            pending.resolve({ data: pending.step.data ?? 'after-shot' });
            await Promise.resolve();
            await Promise.resolve();
            await Promise.resolve();
            events.push(`reveal-acknowledged-${n}`);
            return { result: { value: base() + 50 } };
          }
          if (pending?.step.mode === 'during') {
            events.push(`reveal-acknowledged-pending-${n}`);
            const revealAt = base() + 30;
            setTimeout(() => {
              if (pending.step.refuse) {
                events.push(`capture-refused-${n}`);
                pending.settledAt = base() + 50;
                pending.settling = true;
                pending.reject(new Error(pending.step.refuse));
              } else {
                events.push(`capture-leaked-${n}`);
                pending.settledAt = base() + 50;
                pending.settling = true;
                pending.resolve({ data: pending.step.data ?? 'visible-extension-pixels' });
              }
            }, 0);
            return { result: { value: revealAt } };
          }
          return { result: { value: base() + 50 } };
        }
        if (isHide(expression)) {
          events.push('hide');
          resolveCapture = undefined;
          return { result: { value: true } };
        }
        if (expression === 'delete document.body.dataset.clicked; true')
          return { result: { value: true } };
        if (expression === 'document.body.dataset.clicked === "yes"')
          return { result: { value: false } };
        return { result: { value: false } };
      };
      const next = chain.then(run, run);
      chain = next.catch(() => {});
      return next;
    },
  };
  return { client, reader, events };
}
