// Runs before the page's own scripts. dash.js keeps its players in closures, so
// one can only be found if it is noted when it is created: this watches for
// window.dashjs and wraps MediaPlayer().create(). It does nothing else.
(function () {
  'use strict';
  if (window.__usbDash || window.dashjs) return;
  const made = [];                                    // the last few players created
  Object.defineProperty(window, '__usbDash', { value: made });

  const wrapped = new WeakSet();
  function wrap(orig) {
    if (typeof orig !== 'function' || wrapped.has(orig)) return orig;
    const MediaPlayer = function () {
      const factory = orig.apply(this, arguments);
      const create = factory && factory.create;
      if (typeof create === 'function') {
        factory.create = function () {
          const p = create.apply(this, arguments);
          made.push(p);
          if (made.length > 5) made.shift();
          return p;
        };
      }
      return factory;
    };
    Object.setPrototypeOf(MediaPlayer, orig);         // events, errors, ...
    wrapped.add(MediaPlayer);
    return MediaPlayer;
  }

  // dash.js first publishes an empty object and adds MediaPlayer to it, then
  // publishes its module, whose exports are read-only.
  function adopt(lib) {
    if (!lib || typeof lib !== 'object') return lib;
    if (lib.MediaPlayer) {
      return wrapped.has(lib.MediaPlayer) ? lib
        : Object.create(lib, { MediaPlayer: { value: wrap(lib.MediaPlayer), writable: true, enumerable: true } });
    }
    let mp;
    Object.defineProperty(lib, 'MediaPlayer', {
      configurable: true, enumerable: true, get: () => mp, set: (x) => { mp = wrap(x); },
    });
    return lib;
  }

  let current;
  Object.defineProperty(window, 'dashjs', {
    configurable: true, enumerable: false,
    get: () => current,
    set: (lib) => { try { current = adopt(lib); } catch (e) { current = lib; } },
  });
})();
