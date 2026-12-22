/**
 * Browser preflight polyfill: runs as the first head script of every rendered
 * index page, ahead of the module-loader queue, the boot graph global and the
 * module scripts. Every fill is guarded in the browser itself, so a current
 * engine applies nothing: the JavaScript fills each check
 * `typeof !== 'function'`, and the CSS anchor-positioning fallback activates
 * only when `CSS.supports('anchor-name', ...)` is false. A polyfilled page
 * logs `[preflight] polyfill applied: ...` once, listing what that engine
 * lacked.
 *
 * Why it exists: the client and the boot rows call `Promise.withResolvers`,
 * `AbortSignal.any` and friends unguarded, so an older WebView stalls before
 * its first WebSocket frame. Menu surfaces position with CSS anchor
 * positioning; without support the fallback repositions them as fixed boxes
 * near their trigger (`data-dsh-anchor-fallback="1"`). `[data-context-menu]`
 * peers are not covered by the fallback.
 */
const POLYFILL_SOURCE = `(function () {
  var g = typeof globalThis !== 'undefined' ? globalThis : typeof self !== 'undefined' ? self : this;
  var applied = [];
  function def(obj, name, value) {
    try { Object.defineProperty(obj, name, { value: value, writable: true, configurable: true, enumerable: false }); }
    catch (e) { try { obj[name] = value; } catch (e2) {} }
  }
  if (typeof Promise !== 'undefined' && typeof Promise.withResolvers !== 'function') {
    def(Promise, 'withResolvers', function () {
      var resolve, reject;
      var promise = new Promise(function (res, rej) { resolve = res; reject = rej; });
      return { promise: promise, resolve: resolve, reject: reject };
    });
    applied.push('Promise.withResolvers');
  }
  if (typeof Promise !== 'undefined' && typeof Promise.try !== 'function') {
    def(Promise, 'try', function (fn) {
      var args = Array.prototype.slice.call(arguments, 1);
      return new Promise(function (resolve) { resolve(fn.apply(undefined, args)); });
    });
    applied.push('Promise.try');
  }
  if (typeof AbortSignal !== 'undefined' && typeof AbortController !== 'undefined') {
    if (typeof AbortSignal.any !== 'function') {
      def(AbortSignal, 'any', function (signals) {
        if (signals === null || signals === undefined || typeof signals[Symbol.iterator] !== 'function') {
          throw new TypeError('AbortSignal.any requires an iterable of AbortSignal');
        }
        var controller = new AbortController();
        var list = [];
        var iterator = signals[Symbol.iterator]();
        var step = iterator.next();
        while (!step.done) {
          if (!(step.value instanceof AbortSignal)) throw new TypeError('AbortSignal.any requires AbortSignal items');
          list.push(step.value);
          step = iterator.next();
        }
        var index;
        for (index = 0; index < list.length; index += 1) {
          if (list[index].aborted) { controller.abort(list[index].reason); return controller.signal; }
        }
        var listeners = [];
        function cleanup() {
          for (var i = 0; i < listeners.length; i += 1) listeners[i].signal.removeEventListener('abort', listeners[i].handler);
          listeners.length = 0;
        }
        function bind(signal) {
          var handler = function () { cleanup(); controller.abort(signal.reason); };
          signal.addEventListener('abort', handler, { once: true });
          listeners.push({ signal: signal, handler: handler });
        }
        for (index = 0; index < list.length; index += 1) bind(list[index]);
        return controller.signal;
      });
      applied.push('AbortSignal.any');
    }
    if (typeof AbortSignal.prototype.throwIfAborted !== 'function') {
      def(AbortSignal.prototype, 'throwIfAborted', function () {
        if (!this.aborted) return;
        if (this.reason !== undefined) throw this.reason;
        throw new DOMException('The operation was aborted.', 'AbortError');
      });
      applied.push('AbortSignal.prototype.throwIfAborted');
    }
    if (typeof AbortSignal.timeout !== 'function') {
      def(AbortSignal, 'timeout', function (ms) {
        var controller = new AbortController();
        setTimeout(function () {
          controller.abort(new DOMException('The operation timed out.', 'TimeoutError'));
        }, ms);
        return controller.signal;
      });
      applied.push('AbortSignal.timeout');
    }
  }
  var cryptoObj = g.crypto;
  if (cryptoObj && typeof cryptoObj.randomUUID !== 'function' && typeof cryptoObj.getRandomValues === 'function') {
    def(cryptoObj, 'randomUUID', function () {
      var bytes = new Uint8Array(16);
      cryptoObj.getRandomValues(bytes);
      bytes[6] = (bytes[6] & 15) | 64;
      bytes[8] = (bytes[8] & 63) | 128;
      var out = '';
      for (var i = 0; i < 16; i += 1) {
        var hex = bytes[i].toString(16);
        out += hex.length < 2 ? '0' + hex : hex;
        if (i === 3 || i === 5 || i === 7 || i === 9) out += '-';
      }
      return out;
    });
    applied.push('crypto.randomUUID');
  }
  if (typeof Object.hasOwn !== 'function') {
    def(Object, 'hasOwn', function (target, key) {
      if (target === null || target === undefined) throw new TypeError('Object.hasOwn called on null or undefined');
      return Object.prototype.hasOwnProperty.call(target, key);
    });
    applied.push('Object.hasOwn');
  }
  var arrayProto = Array.prototype;
  if (typeof arrayProto.at !== 'function') {
    def(arrayProto, 'at', function (index) {
      var length = this.length;
      var relative = Math.trunc(Number(index)) || 0;
      var target = relative < 0 ? length + relative : relative;
      if (target < 0 || target >= length) return undefined;
      return this[target];
    });
    applied.push('Array.prototype.at');
  }
  if (typeof arrayProto.findLast !== 'function') {
    def(arrayProto, 'findLast', function (callback, thisArg) {
      for (var i = this.length - 1; i >= 0; i -= 1) {
        if (callback.call(thisArg, this[i], i, this)) return this[i];
      }
      return undefined;
    });
    applied.push('Array.prototype.findLast');
  }
  if (typeof arrayProto.findLastIndex !== 'function') {
    def(arrayProto, 'findLastIndex', function (callback, thisArg) {
      for (var i = this.length - 1; i >= 0; i -= 1) {
        if (callback.call(thisArg, this[i], i, this)) return i;
      }
      return -1;
    });
    applied.push('Array.prototype.findLastIndex');
  }
  if (typeof arrayProto.toSorted !== 'function') {
    def(arrayProto, 'toSorted', function (compareFn) {
      var copy = Array.prototype.slice.call(this);
      copy.sort(compareFn);
      return copy;
    });
    applied.push('Array.prototype.toSorted');
  }
  if (typeof arrayProto.toReversed !== 'function') {
    def(arrayProto, 'toReversed', function () {
      var copy = Array.prototype.slice.call(this);
      copy.reverse();
      return copy;
    });
    applied.push('Array.prototype.toReversed');
  }
  if (typeof arrayProto.toSpliced !== 'function') {
    def(arrayProto, 'toSpliced', function () {
      var copy = Array.prototype.slice.call(this);
      copy.splice.apply(copy, arguments);
      return copy;
    });
    applied.push('Array.prototype.toSpliced');
  }
  if (typeof arrayProto.with !== 'function') {
    def(arrayProto, 'with', function (index, value) {
      var copy = Array.prototype.slice.call(this);
      var relative = Math.trunc(Number(index)) || 0;
      var target = relative < 0 ? copy.length + relative : relative;
      if (target < 0 || target >= copy.length) throw new RangeError('Invalid index');
      copy[target] = value;
      return copy;
    });
    applied.push('Array.prototype.with');
  }
  if (typeof URL === 'function') {
    if (typeof URL.canParse !== 'function') {
      def(URL, 'canParse', function (input, base) {
        try {
          if (base === undefined) new URL(input);
          else new URL(input, base);
          return true;
        } catch (e) { return false; }
      });
      applied.push('URL.canParse');
    }
    if (typeof URL.parse !== 'function') {
      def(URL, 'parse', function (input, base) {
        try {
          return base === undefined ? new URL(input) : new URL(input, base);
        } catch (e) { return null; }
      });
      applied.push('URL.parse');
    }
  }
  if (typeof structuredClone !== 'function') {
    var cloneValue = function (value, seen) {
      if (value === null || typeof value !== 'object') return value;
      if (seen.has(value)) return seen.get(value);
      var tag = Object.prototype.toString.call(value);
      if (tag === '[object Date]') return new Date(value.getTime());
      if (tag === '[object RegExp]') {
        var pattern = new RegExp(value.source, value.flags);
        pattern.lastIndex = value.lastIndex;
        return pattern;
      }
      if (tag === '[object ArrayBuffer]') return value.slice(0);
      if (tag === '[object DataView]') return new DataView(value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength));
      if (ArrayBuffer.isView(value)) {
        var view = new value.constructor(value.length);
        view.set(value);
        return view;
      }
      var out, i, keys;
      if (tag === '[object Map]') {
        out = new Map();
        seen.set(value, out);
        value.forEach(function (item, key) { out.set(cloneValue(key, seen), cloneValue(item, seen)); });
        return out;
      }
      if (tag === '[object Set]') {
        out = new Set();
        seen.set(value, out);
        value.forEach(function (item) { out.add(cloneValue(item, seen)); });
        return out;
      }
      if (Array.isArray(value)) {
        out = [];
        seen.set(value, out);
        for (i = 0; i < value.length; i += 1) out[i] = cloneValue(value[i], seen);
        return out;
      }
      out = {};
      seen.set(value, out);
      keys = Object.keys(value);
      for (i = 0; i < keys.length; i += 1) out[keys[i]] = cloneValue(value[keys[i]], seen);
      return out;
    };
    def(g, 'structuredClone', function (value) { return cloneValue(value, new Map()); });
    applied.push('structuredClone');
  }
  var anchorSupported = true;
  try {
    anchorSupported = typeof CSS !== 'undefined' && typeof CSS.supports === 'function'
      && CSS.supports('anchor-name', '--dsh-preflight') && CSS.supports('position-area', 'top span-left');
  } catch (e) { anchorSupported = false; }
  if (!anchorSupported && typeof MutationObserver !== 'undefined') {
    var MENU_SELECTOR = '[data-model-menu],[data-anchor-side]';
    var placeMenu = function (menu, force) {
      if (!menu || menu.nodeType !== 1) return;
      if (!force && menu.getAttribute('data-dsh-anchor-fallback') === '1') return;
      var trigger = null;
      if (menu.id) {
        try { trigger = document.querySelector('[aria-controls="' + menu.id + '"]'); } catch (e) { trigger = null; }
      }
      if (!trigger) {
        var opened = document.querySelectorAll('[aria-haspopup][aria-expanded="true"]');
        if (opened.length > 0) trigger = opened[opened.length - 1];
      }
      var vw = window.innerWidth || document.documentElement.clientWidth;
      var vh = window.innerHeight || document.documentElement.clientHeight;
      var rect = trigger ? trigger.getBoundingClientRect() : null;
      menu.style.setProperty('position', 'fixed', 'important');
      menu.style.setProperty('position-anchor', 'none', 'important');
      menu.style.setProperty('position-area', 'none', 'important');
      menu.style.setProperty('position-try-fallbacks', 'none', 'important');
      menu.style.setProperty('align-self', 'auto', 'important');
      menu.style.setProperty('justify-self', 'auto', 'important');
      menu.style.setProperty('margin', '0', 'important');
      menu.style.setProperty('right', 'auto', 'important');
      menu.style.setProperty('bottom', 'auto', 'important');
      menu.style.setProperty('max-height', 'min(360px, calc(100vh - 16px))', 'important');
      menu.style.setProperty('overflow', 'auto', 'important');
      menu.style.setProperty('z-index', '1100', 'important');
      var width = menu.offsetWidth || Math.min(320, vw - 16);
      var height = menu.offsetHeight || Math.min(220, vh - 16);
      var left = Math.max(8, vw - width - 12);
      var top = Math.max(8, vh - height - 12);
      if (rect) {
        left = Math.min(Math.max(8, rect.left), Math.max(8, vw - width - 8));
        top = rect.bottom + 6;
        if (top + height > vh - 8) top = Math.max(8, rect.top - height - 6);
      }
      menu.style.setProperty('left', Math.round(left) + 'px', 'important');
      menu.style.setProperty('top', Math.round(top) + 'px', 'important');
      menu.setAttribute('data-dsh-anchor-fallback', '1');
    };
    var scanMenus = function (force) {
      var list;
      try { list = document.querySelectorAll(MENU_SELECTOR); } catch (e) { return; }
      for (var i = 0; i < list.length; i += 1) placeMenu(list[i], force);
    };
    var onResize = function () { scanMenus(true); };
    var startAnchorFallback = function () {
      scanMenus(false);
      var pendingScan = false;
      var scheduleScan = function () {
        if (pendingScan) return;
        pendingScan = true;
        var run = function () { pendingScan = false; scanMenus(false); };
        if (typeof requestAnimationFrame === 'function') requestAnimationFrame(run);
        else setTimeout(run, 16);
      };
      var observer = new MutationObserver(function () { scheduleScan(); });
      observer.observe(document.documentElement, { childList: true, subtree: true });
      window.addEventListener('resize', onResize, false);
    };
    if (document.documentElement) startAnchorFallback();
    else document.addEventListener('DOMContentLoaded', startAnchorFallback);
    applied.push('css-anchor-positioning-fallback');
  }
  if (applied.length > 0) {
    try { console.info('[preflight] polyfill applied: ' + applied.join(', ')); } catch (e) {}
  }
})();`

/** The head `<script>` markup rendered ahead of every other index injection. */
export const PREFLIGHT_MARKUP = `<script>${POLYFILL_SOURCE}</script>`
