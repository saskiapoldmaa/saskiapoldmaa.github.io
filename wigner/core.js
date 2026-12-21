/*
 * Wigner Plotter core: everything runs in the browser.
 *
 * 1. Parse an operator expression in a, adag, alpha, alphastar, exp, sin, ...
 * 2. Apply it to the vacuum |0> in a truncated Fock space of size N.
 *    Exponentials act on vectors (Taylor series with scaling), so no
 *    dense N^3 matrix exponentials are needed in the common case.
 * 3. Build psi(x) from Hermite functions and compute
 *        W(x,p) = (1/pi) * Integral psi*(x+y) psi(x-y) e^{2ipy} dy
 *    with hbar = 1 and x = (a + a^dagger)/sqrt(2), the same convention as
 *    qutip.wigner (g = sqrt(2)).
 */
(function (root) {
  'use strict';

  /* ------------------------- complex scalars ------------------------- */
  const C = (re, im = 0) => ({ re, im });
  const cadd = (a, b) => C(a.re + b.re, a.im + b.im);
  const csub = (a, b) => C(a.re - b.re, a.im - b.im);
  const cmul = (a, b) => C(a.re * b.re - a.im * b.im, a.re * b.im + a.im * b.re);
  const cdiv = (a, b) => { const d = b.re * b.re + b.im * b.im; if (d === 0) throw new Error('Division by zero'); return C((a.re * b.re + a.im * b.im) / d, (a.im * b.re - a.re * b.im) / d); };
  const cexp = a => { const e = Math.exp(a.re); return C(e * Math.cos(a.im), e * Math.sin(a.im)); };
  const clog = a => C(Math.log(Math.hypot(a.re, a.im)), Math.atan2(a.im, a.re));
  const cpow = (a, b) => (a.re === 0 && a.im === 0) ? (b.re === 0 && b.im === 0 ? C(1) : C(0)) : cexp(cmul(b, clog(a)));
  const csqrt = a => cpow(a, C(0.5));
  const I_ = C(0, 1);

  /* ------------------------------ parser ------------------------------ */
  const FUNCS = new Set(['exp', 'sin', 'cos', 'sinh', 'cosh', 'sqrt', 'conj']);
  const NAMES = new Set(['a', 'adag', 'alpha', 'alphastar', 'I', 'i', 'j', 'pi', 'e', 'n']);

  function normalize(src) {
    return src
      .replace(/a\s*†/g, 'adag').replace(/†/g, 'dagger')
      .replace(/a\^\{?\\dagger\}?/g, 'adag')
      .replace(/adagger/g, 'adag').replace(/a_dag(ger)?/g, 'adag').replace(/a\+(?=[\s*)]|$)/g, 'adag')
      .replace(/α\*|alpha\*(?![\w(])/g, 'alphastar')
      .replace(/α/g, 'alpha').replace(/[−–]/g, '-').replace(/\*\*/g, '^').replace(/np\./g, '');
  }

  function tokenize(src) {
    const s = normalize(src), out = [];
    let i = 0;
    while (i < s.length) {
      const c = s[i];
      if (/\s/.test(c)) { i++; continue; }
      if (/[0-9.]/.test(c)) {
        const m = s.slice(i).match(/^(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?/);
        if (!m) throw new Error(`Bad number at "${s.slice(i, i + 6)}"`);
        i += m[0].length;
        let imag = false;
        if (s[i] === 'j' && !/[A-Za-z0-9_]/.test(s[i + 1] || '')) { imag = true; i++; }
        out.push({ t: 'num', v: parseFloat(m[0]), imag });
        continue;
      }
      if (/[A-Za-z_]/.test(c)) {
        const m = s.slice(i).match(/^[A-Za-z_][A-Za-z_0-9]*/)[0];
        i += m.length;
        if (FUNCS.has(m)) out.push({ t: 'fn', v: m });
        else if (NAMES.has(m)) out.push({ t: 'id', v: m });
        else throw new Error(`Unknown name "${m}". Use a, adag, alpha, alphastar, exp, sin, cos, sinh, cosh.`);
        continue;
      }
      if ('+-*/^()'.includes(c)) { out.push({ t: 'op', v: c }); i++; continue; }
      throw new Error(`Unexpected character "${c}"`);
    }
    // implicit multiplication: "2 a", "alpha adag", "(..)(..)", "a exp(...)"
    const res = [];
    for (let k = 0; k < out.length; k++) {
      const prev = res[res.length - 1], cur = out[k];
      const prevEnds = prev && (prev.t === 'num' || prev.t === 'id' || (prev.t === 'op' && prev.v === ')'));
      const curStarts = cur.t === 'num' || cur.t === 'id' || cur.t === 'fn' || (cur.t === 'op' && cur.v === '(');
      if (prevEnds && curStarts) res.push({ t: 'op', v: '*' });
      res.push(cur);
    }
    return res;
  }

  function parse(src) {
    if (!src || !src.trim()) throw new Error('Type an operator, e.g. adag^2 or exp(alpha adag - alphastar a)');
    const toks = tokenize(src);
    let p = 0;
    const peek = () => toks[p], eat = v => { const t = toks[p]; if (!t || t.v !== v) throw new Error(`Expected "${v}"`); p++; return t; };
    function expr() {
      let n = term();
      while (peek() && peek().t === 'op' && (peek().v === '+' || peek().v === '-')) { const o = toks[p++].v; n = { k: o === '+' ? 'add' : 'sub', a: n, b: term() }; }
      return n;
    }
    function term() {
      let n = unary();
      while (peek() && peek().t === 'op' && (peek().v === '*' || peek().v === '/')) { const o = toks[p++].v; n = { k: o === '*' ? 'mul' : 'div', a: n, b: unary() }; }
      return n;
    }
    function unary() {
      if (peek() && peek().t === 'op' && (peek().v === '-' || peek().v === '+')) { const o = toks[p++].v; const u = unary(); return o === '-' ? { k: 'neg', a: u } : u; }
      return power();
    }
    function power() {
      const base = atom();
      if (peek() && peek().t === 'op' && peek().v === '^') { p++; return { k: 'pow', a: base, b: unary() }; }
      return base;
    }
    function atom() {
      const t = toks[p++];
      if (!t) throw new Error('Expression ends too early');
      if (t.t === 'num') return { k: 'num', v: t.imag ? C(0, t.v) : C(t.v) };
      if (t.t === 'id') return { k: 'id', v: t.v };
      if (t.t === 'fn') { eat('('); const a = expr(); eat(')'); return { k: 'fn', f: t.v, a }; }
      if (t.v === '(') { const a = expr(); eat(')'); return { k: 'paren', a }; }
      throw new Error(`Unexpected "${t.v}"`);
    }
    const tree = expr();
    if (p < toks.length) throw new Error(`Unexpected "${toks[p].v}"`);
    return tree;
  }

  const usesAlpha = n => !!n && (n.k === 'id' ? (n.v === 'alpha' || n.v === 'alphastar') : usesAlpha(n.a) || usesAlpha(n.b));
  const isScalar = n => n.k === 'num' || (n.k === 'id' && n.v !== 'a' && n.v !== 'adag' && n.v !== 'n') || (n.k !== 'id' && n.k !== 'num' && isScalar(n.a) && (!n.b || isScalar(n.b)));

  /* --------------------------- scalar evaluation --------------------------- */
  function scalar(n, alpha) {
    switch (n.k) {
      case 'num': return n.v;
      case 'id':
        if (n.v === 'alpha') return alpha;
        if (n.v === 'alphastar') return C(alpha.re, -alpha.im);
        if (n.v === 'i' || n.v === 'j') return I_;
        if (n.v === 'pi') return C(Math.PI);
        if (n.v === 'e') return C(Math.E);
        if (n.v === 'I') return C(1);
        throw new Error('not scalar');
      case 'paren': return scalar(n.a, alpha);
      case 'neg': { const v = scalar(n.a, alpha); return C(-v.re, -v.im); }
      case 'add': return cadd(scalar(n.a, alpha), scalar(n.b, alpha));
      case 'sub': return csub(scalar(n.a, alpha), scalar(n.b, alpha));
      case 'mul': return cmul(scalar(n.a, alpha), scalar(n.b, alpha));
      case 'div': return cdiv(scalar(n.a, alpha), scalar(n.b, alpha));
      case 'pow': return cpow(scalar(n.a, alpha), scalar(n.b, alpha));
      case 'fn': {
        const x = scalar(n.a, alpha);
        switch (n.f) {
          case 'exp': return cexp(x);
          case 'sqrt': return csqrt(x);
          case 'conj': return C(x.re, -x.im);
          case 'cosh': return cmul(C(0.5), cadd(cexp(x), cexp(C(-x.re, -x.im))));
          case 'sinh': return cmul(C(0.5), csub(cexp(x), cexp(C(-x.re, -x.im))));
          case 'cos': { const ix = cmul(I_, x); return cmul(C(0.5), cadd(cexp(ix), cexp(C(-ix.re, -ix.im)))); }
          case 'sin': { const ix = cmul(I_, x); return cdiv(csub(cexp(ix), cexp(C(-ix.re, -ix.im))), C(0, 2)); }
        }
      }
    }
    throw new Error('Cannot evaluate');
  }

  /* ----------------------- vectors and dense matrices ----------------------- */
  // Vectors: {re: Float64Array(N), im: Float64Array(N)}; matrices: same with N*N, row-major.
  const vzero = N => ({ re: new Float64Array(N), im: new Float64Array(N) });
  const vcopy = v => ({ re: v.re.slice(), im: v.im.slice() });
  function vaxpy(y, s, x) { for (let k = 0; k < y.re.length; k++) { const r = x.re[k], i = x.im[k]; y.re[k] += s.re * r - s.im * i; y.im[k] += s.re * i + s.im * r; } return y; }
  function vscale(x, s) { const y = vzero(x.re.length); return vaxpy(y, s, x); }
  const vnorm = v => { let t = 0; for (let k = 0; k < v.re.length; k++) t += v.re[k] * v.re[k] + v.im[k] * v.im[k]; return Math.sqrt(t); };

  function applyA(v) { const N = v.re.length, y = vzero(N); for (let k = 0; k < N - 1; k++) { const s = Math.sqrt(k + 1); y.re[k] = s * v.re[k + 1]; y.im[k] = s * v.im[k + 1]; } return y; }
  function applyAdag(v) { const N = v.re.length, y = vzero(N); for (let k = 1; k < N; k++) { const s = Math.sqrt(k); y.re[k] = s * v.re[k - 1]; y.im[k] = s * v.im[k - 1]; } return y; }
  function applyNum(v) { const y = vcopy(v); for (let k = 0; k < y.re.length; k++) { y.re[k] *= k; y.im[k] *= k; } return y; }

  function mzero(N) { return { N, re: new Float64Array(N * N), im: new Float64Array(N * N) }; }
  function meye(N, s = C(1)) { const M = mzero(N); for (let k = 0; k < N; k++) { M.re[k * N + k] = s.re; M.im[k * N + k] = s.im; } return M; }
  function madd(A, B, s = C(1)) { const M = { N: A.N, re: A.re.slice(), im: A.im.slice() }; for (let k = 0; k < M.re.length; k++) { M.re[k] += s.re * B.re[k] - s.im * B.im[k]; M.im[k] += s.re * B.im[k] + s.im * B.re[k]; } return M; }
  function mscale(A, s) { return madd(mzero(A.N), A, s); }
  function mmul(A, B) {
    const N = A.N, M = mzero(N);
    for (let i = 0; i < N; i++) for (let k = 0; k < N; k++) {
      const ar = A.re[i * N + k], ai = A.im[i * N + k];
      if (ar === 0 && ai === 0) continue;
      const ro = i * N, ko = k * N;
      for (let j = 0; j < N; j++) { const br = B.re[ko + j], bi = B.im[ko + j]; M.re[ro + j] += ar * br - ai * bi; M.im[ro + j] += ar * bi + ai * br; }
    }
    return M;
  }
  function mvec(A, v) {
    const N = A.N, y = vzero(N);
    for (let i = 0; i < N; i++) { let r = 0, m = 0; const o = i * N; for (let k = 0; k < N; k++) { const ar = A.re[o + k], ai = A.im[o + k]; r += ar * v.re[k] - ai * v.im[k]; m += ar * v.im[k] + ai * v.re[k]; } y.re[i] = r; y.im[i] = m; }
    return y;
  }
  function mnorm1(A) { const N = A.N; let best = 0; for (let j = 0; j < N; j++) { let s = 0; for (let i = 0; i < N; i++) s += Math.hypot(A.re[i * N + j], A.im[i * N + j]); if (s > best) best = s; } return best; }
  function mA(N) { const M = mzero(N); for (let k = 0; k < N - 1; k++) M.re[k * N + k + 1] = Math.sqrt(k + 1); return M; }
  function mAdag(N) { const M = mzero(N); for (let k = 1; k < N; k++) M.re[k * N + k - 1] = Math.sqrt(k); return M; }

  // exp(A) v via scaled Taylor series: [exp(A/s)]^s v. Cost ~ N^2 per term.
  function expmv(A, v, t = C(1)) {
    const A2 = mscale(A, t), nrm = mnorm1(A2), steps = Math.max(1, Math.ceil(nrm / 0.5));
    const As = mscale(A2, C(1 / steps));
    let x = vcopy(v);
    for (let s = 0; s < steps; s++) {
      let term = vcopy(x), acc = vcopy(x);
      for (let k = 1; k < 60; k++) {
        term = mvec(As, term);
        const inv = 1 / k; for (let q = 0; q < term.re.length; q++) { term.re[q] *= inv; term.im[q] *= inv; }
        vaxpy(acc, C(1), term);
        if (vnorm(term) <= 1e-15 * (vnorm(acc) + 1e-300)) break;
      }
      x = acc;
    }
    return x;
  }

  // Dense exp(A) by scaling & squaring (only for exp nested inside another exp).
  function expm(A) {
    const nrm = mnorm1(A), sq = Math.max(0, Math.ceil(Math.log2(nrm / 0.5)));
    const As = mscale(A, C(1 / Math.pow(2, sq)));
    let term = meye(A.N), acc = meye(A.N);
    for (let k = 1; k < 30; k++) { term = mscale(mmul(term, As), C(1 / k)); acc = madd(acc, term); if (mnorm1(term) < 1e-16) break; }
    for (let s = 0; s < sq; s++) acc = mmul(acc, acc);
    return acc;
  }

  /* -------------------------- operator evaluation -------------------------- */
  function intPow(n, alpha) {
    if (!isScalar(n.b)) throw new Error('Powers must be numbers, e.g. adag^3');
    const e = scalar(n.b, alpha);
    if (Math.abs(e.im) > 1e-12 || Math.abs(e.re - Math.round(e.re)) > 1e-12 || e.re < 0) throw new Error('Operator powers must be whole numbers ≥ 0');
    return Math.round(e.re);
  }

  function toMatrix(n, alpha, N) {
    if (isScalar(n)) return meye(N, scalar(n, alpha));
    switch (n.k) {
      case 'id': return n.v === 'a' ? mA(N) : n.v === 'adag' ? mAdag(N) : (() => { const M = mzero(N); for (let k = 0; k < N; k++) M.re[k * N + k] = k; return M; })();
      case 'paren': return toMatrix(n.a, alpha, N);
      case 'neg': return mscale(toMatrix(n.a, alpha, N), C(-1));
      case 'add': return madd(toMatrix(n.a, alpha, N), toMatrix(n.b, alpha, N));
      case 'sub': return madd(toMatrix(n.a, alpha, N), toMatrix(n.b, alpha, N), C(-1));
      case 'mul':
        if (isScalar(n.a)) return mscale(toMatrix(n.b, alpha, N), scalar(n.a, alpha));
        if (isScalar(n.b)) return mscale(toMatrix(n.a, alpha, N), scalar(n.b, alpha));
        return mmul(toMatrix(n.a, alpha, N), toMatrix(n.b, alpha, N));
      case 'div':
        if (!isScalar(n.b)) throw new Error('Can only divide by numbers');
        return mscale(toMatrix(n.a, alpha, N), cdiv(C(1), scalar(n.b, alpha)));
      case 'pow': { const k = intPow(n, alpha); let M = meye(N), B = toMatrix(n.a, alpha, N); for (let q = 0; q < k; q++) M = mmul(M, B); return M; }
      case 'fn': {
        const A = toMatrix(n.a, alpha, N);
        const ex = s => expm(mscale(A, s));
        switch (n.f) {
          case 'exp': return expm(A);
          case 'cosh': return mscale(madd(ex(C(1)), ex(C(-1))), C(0.5));
          case 'sinh': return mscale(madd(ex(C(1)), ex(C(-1)), C(-1)), C(0.5));
          case 'cos': return mscale(madd(ex(I_), ex(C(0, -1))), C(0.5));
          case 'sin': return mscale(madd(ex(I_), ex(C(0, -1)), C(-1)), C(0, -0.5));
          default: throw new Error(`${n.f}() only works on numbers`);
        }
      }
    }
    throw new Error('Cannot build operator');
  }

  // Apply the operator tree to vector v (right to left), avoiding dense matrices where possible.
  function apply(n, v, alpha) {
    if (isScalar(n)) return vscale(v, scalar(n, alpha));
    const N = v.re.length;
    switch (n.k) {
      case 'id': return n.v === 'a' ? applyA(v) : n.v === 'adag' ? applyAdag(v) : applyNum(v);
      case 'paren': return apply(n.a, v, alpha);
      case 'neg': return vscale(apply(n.a, v, alpha), C(-1));
      case 'add': return vaxpy(apply(n.a, v, alpha), C(1), apply(n.b, v, alpha));
      case 'sub': return vaxpy(apply(n.a, v, alpha), C(-1), apply(n.b, v, alpha));
      case 'mul': return apply(n.a, apply(n.b, v, alpha), alpha);
      case 'div':
        if (!isScalar(n.b)) throw new Error('Can only divide by numbers');
        return vscale(apply(n.a, v, alpha), cdiv(C(1), scalar(n.b, alpha)));
      case 'pow': { const k = intPow(n, alpha); let x = v; for (let q = 0; q < k; q++) x = apply(n.a, x, alpha); return x; }
      case 'fn': {
        const A = toMatrix(n.a, alpha, N);
        switch (n.f) {
          case 'exp': return expmv(A, v);
          case 'cosh': return vscale(vaxpy(expmv(A, v), C(1), expmv(A, v, C(-1))), C(0.5));
          case 'sinh': return vscale(vaxpy(expmv(A, v), C(-1), expmv(A, v, C(-1))), C(0.5));
          case 'cos': return vscale(vaxpy(expmv(A, v, I_), C(1), expmv(A, v, C(0, -1))), C(0.5));
          case 'sin': return vscale(vaxpy(expmv(A, v, I_), C(-1), expmv(A, v, C(0, -1))), C(0, -0.5));
          default: throw new Error(`${n.f}() only works on numbers`);
        }
      }
    }
    throw new Error('Cannot apply operator');
  }

  function countLadder(n) { if (!n) return 0; if (n.k === 'id' && (n.v === 'a' || n.v === 'adag')) return 1; if (n.k === 'pow') return countLadder(n.a) * (isScalar(n.b) ? Math.max(1, Math.abs(Math.round(scalar(n.b, C(0)).re))) : 1); return countLadder(n.a) + countLadder(n.b); }

  /* ------------------------------- the state ------------------------------- */
  function buildState(tree, alpha, Nforce) {
    const amp = Math.hypot(alpha.re, alpha.im);
    let N = Nforce || Math.min(140, Math.max(40, Math.ceil(30 + 6 * amp * amp + 8 * amp + 4 * countLadder(tree))));
    const v0 = vzero(N); v0.re[0] = 1;
    let psi = apply(tree, v0, alpha);
    let nr = vnorm(psi), zero = false;
    if (!(nr > 1e-12) || !isFinite(nr)) { psi = v0; nr = 1; zero = true; }
    for (let k = 0; k < N; k++) { psi.re[k] /= nr; psi.im[k] /= nr; }
    // weight in the top 10% of Fock levels: a truncation warning
    let tail = 0; for (let k = Math.floor(0.9 * N); k < N; k++) tail += psi.re[k] ** 2 + psi.im[k] ** 2;
    return { psi, N, zero, tail };
  }

  // <x>, <p>, Delta x, Delta p, <n> with x = (a+a†)/√2, p = i(a†-a)/√2
  function moments(psi) {
    const N = psi.re.length;
    const ax = applyA(psi), ax2 = applyA(ax);
    const dot = (u, w) => { let r = 0, m = 0; for (let k = 0; k < N; k++) { r += u.re[k] * w.re[k] + u.im[k] * w.im[k]; m += u.re[k] * w.im[k] - u.im[k] * w.re[k]; } return C(r, m); };
    const a1 = dot(psi, ax);          // <a>
    const a2 = dot(psi, ax2);         // <a^2>
    const nn = dot(ax, ax).re;        // <a† a>
    const x = Math.SQRT2 * a1.re, p = Math.SQRT2 * a1.im;
    const x2 = (2 * a2.re + 2 * nn + 1) / 2, p2 = (-2 * a2.re + 2 * nn + 1) / 2;
    const dx = Math.sqrt(Math.max(0, x2 - x * x)), dp = Math.sqrt(Math.max(0, p2 - p * p));
    return { x, p, dx, dp, n: nn };
  }

  /* ---------------------------- Wigner function ---------------------------- */
  function wignerGrid(psi, L, P) {
    const N = psi.re.length, h = 2 * L / (P - 1), off = P - 1, T = 3 * (P - 1) + 1;
    // psi(t) on t in [-3L, 3L] from normalised Hermite functions
    const pr = new Float64Array(T), pi = new Float64Array(T);
    const c0 = Math.pow(Math.PI, -0.25);
    for (let q = 0; q < T; q++) {
      const t = -3 * L + q * h;
      let fm = 0, f = c0 * Math.exp(-t * t / 2), r = psi.re[0] * f, m = psi.im[0] * f;
      for (let n = 0; n < N - 1; n++) {
        const fn = Math.sqrt(2 / (n + 1)) * t * f - Math.sqrt(n / (n + 1)) * fm;
        fm = f; f = fn;
        r += psi.re[n + 1] * f; m += psi.im[n + 1] * f;
      }
      pr[q] = r; pi[q] = m;
    }
    const K = P - 1;
    const xs = new Float64Array(P), ps = new Float64Array(P);
    for (let i = 0; i < P; i++) { xs[i] = -L + i * h; ps[i] = -L + i * h; }
    // e^{2 i p y_k} tables
    const cs = new Float64Array(P * (K + 1)), sn = new Float64Array(P * (K + 1));
    for (let j = 0; j < P; j++) for (let k = 0; k <= K; k++) { const ph = 2 * ps[j] * k * h; cs[j * (K + 1) + k] = Math.cos(ph); sn[j * (K + 1) + k] = Math.sin(ph); }
    const W = new Float64Array(P * P); // W[j*P + i] : row = p, column = x
    const fr = new Float64Array(K + 1), fi = new Float64Array(K + 1);
    for (let i = 0; i < P; i++) {
      const c = i + off;
      for (let k = 0; k <= K; k++) {
        // f = conj(psi(x+y)) * psi(x-y)
        const ar = pr[c + k], ai = -pi[c + k], br = pr[c - k], bi = pi[c - k];
        fr[k] = ar * br - ai * bi; fi[k] = ar * bi + ai * br;
      }
      for (let j = 0; j < P; j++) {
        const o = j * (K + 1);
        let s = fr[0];
        for (let k = 1; k <= K; k++) s += 2 * (fr[k] * cs[o + k] - fi[k] * sn[o + k]);
        W[j * P + i] = s * h / Math.PI;
      }
    }
    // position density straight from psi
    const rhoX = new Float64Array(P);
    for (let i = 0; i < P; i++) rhoX[i] = pr[i + off] ** 2 + pi[i + off] ** 2;
    return { xs, ps, W, rhoX, h };
  }

  // Choose a plotting window that contains the state, and a grid fine enough to avoid aliasing.
  function chooseGrid(mo) {
    const ext = Math.max(Math.abs(mo.x) + 4 * mo.dx, Math.abs(mo.p) + 4 * mo.dp, 4.5);
    const L = Math.min(14, Math.ceil(ext * 2) / 2);
    let P = Math.max(81, Math.ceil(1.35 * 4 * L * L / Math.PI) + 1);
    P = Math.min(P, 241); if (P % 2 === 0) P++;
    return { L, P };
  }

  function compute(expr, alpha, opts = {}) {
    const tree = typeof expr === 'string' ? parse(expr) : expr;
    const st = buildState(tree, alpha, opts.N);
    const mo = moments(st.psi);
    const g = opts.L ? { L: opts.L, P: opts.P || 101 } : chooseGrid(mo);
    const wg = wignerGrid(st.psi, g.L, g.P);
    return Object.assign({ tree, L: g.L, P: g.P }, st, mo, wg);
  }

  /* ----------------------------- LaTeX output ----------------------------- */
  function tex(n, parent) {
    const wrap = s => `\\left(${s}\\right)`;
    switch (n.k) {
      case 'num': {
        const { re, im } = n.v, f = x => (+x.toFixed(6)).toString();
        if (im === 0) return f(re);
        if (re === 0) return (im === 1 ? '' : f(im)) + 'i';
        return wrap(`${f(re)}+${f(im)}i`);
      }
      case 'id': return { a: '\\hat a', adag: '\\hat a^{\\dagger}', n: '\\hat n', alpha: '\\alpha', alphastar: '\\alpha^{*}', i: 'i', j: 'i', pi: '\\pi', e: 'e', I: '\\mathbb{1}' }[n.v];
      case 'paren': return wrap(tex(n.a));
      case 'neg': return '-' + tex(n.a, 'neg');
      case 'add': return `${tex(n.a)} + ${tex(n.b)}`;
      case 'sub': return `${tex(n.a)} - ${tex(n.b, 'sub')}`;
      case 'mul': {
        const l = tex(n.a, 'mul'), r = tex(n.b, 'mul');
        const lw = (n.a.k === 'add' || n.a.k === 'sub') ? wrap(l) : l, rw = (n.b.k === 'add' || n.b.k === 'sub') ? wrap(r) : r;
        const needDot = n.a.k === 'num' && n.b.k === 'num';
        return lw + (needDot ? ' \\cdot ' : '\\,') + rw;
      }
      case 'div': return `\\frac{${tex(n.a)}}{${tex(n.b)}}`;
      case 'pow': {
        if (n.a.k === 'id' && n.a.v === 'adag') return `\\hat a^{\\dagger ${tex(n.b)}}`;
        const b = (n.a.k === 'id' || n.a.k === 'num' || n.a.k === 'paren') ? tex(n.a) : wrap(tex(n.a));
        return `${b}^{${tex(n.b)}}`;
      }
      case 'fn':
        if (n.f === 'exp') return `e^{${tex(n.a)}}`;
        if (n.f === 'sqrt') return `\\sqrt{${tex(n.a)}}`;
        if (n.f === 'conj') return `\\overline{${tex(n.a)}}`;
        return `\\${n.f}\\left(${tex(n.a)}\\right)`;
    }
    return '';
  }

  root.WignerCore = { parse, compute, buildState, moments, wignerGrid, chooseGrid, tex: t => tex(t), usesAlpha, C };
})(typeof window !== 'undefined' ? window : globalThis);
