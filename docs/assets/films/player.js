// Plays a code-drawn film in the browser. The film's own scripts expose
// window.render(t), window.DUR and window.READY (the same hooks the offline
// video renderer uses); this file only adds a clock and transport controls.
(function () {
  'use strict';
  const fit = document.getElementById('fit');
  const film = document.getElementById('film');
  const big = document.getElementById('big');
  const toggle = document.getElementById('toggle');
  const seek = document.getElementById('seek');
  const clock = document.getElementById('clock');
  const POSTER = Number(document.body.dataset.poster || 0);
  const PLAY = '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M4 2l10 6-10 6z"/></svg>';
  const PAUSE = '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M3 2h4v12H3zM9 2h4v12H9z"/></svg>';

  let t = POSTER;
  let playing = false;
  let started = false;
  let last = 0;

  function layout() {
    const k = window.innerWidth / 1920;
    film.style.transform = 'scale(' + k + ')';
    fit.style.height = 1080 * k + 'px';
  }
  function fmt(s) {
    const m = Math.floor(s / 60);
    return m + ':' + String(Math.floor(s % 60)).padStart(2, '0');
  }
  function draw() {
    window.render(t);
    seek.value = String(started ? t : 0);
    clock.textContent = fmt(started ? t : 0) + ' / ' + fmt(window.DUR);
  }
  function setPlaying(on) {
    playing = on;
    toggle.innerHTML = on ? PAUSE : PLAY;
    toggle.setAttribute('aria-label', on ? 'Pause' : 'Play');
    if (on) {
      big.hidden = true;
      last = performance.now();
      requestAnimationFrame(tick);
    }
  }
  function tick(now) {
    if (!playing) return;
    t += Math.min(0.1, (now - last) / 1000);
    last = now;
    if (t >= window.DUR) {
      t = window.DUR;
      draw();
      setPlaying(false);
      return;
    }
    draw();
    requestAnimationFrame(tick);
  }
  function play() {
    if (!started || t >= window.DUR) t = 0;
    started = true;
    setPlaying(true);
  }
  function flip() {
    if (playing) setPlaying(false);
    else play();
  }
  function boot() {
    if (!window.READY) {
      setTimeout(boot, 50);
      return;
    }
    seek.max = String(window.DUR);
    toggle.innerHTML = PLAY;
    draw();
    big.addEventListener('click', play);
    toggle.addEventListener('click', flip);
    fit.addEventListener('click', function (e) {
      if (e.target !== big && !big.contains(e.target) && started) flip();
    });
    seek.addEventListener('input', function () {
      started = true;
      big.hidden = true;
      t = Number(seek.value);
      draw();
    });
    document.addEventListener('keydown', function (e) {
      if (e.code === 'Space' && e.target !== toggle && e.target !== big) {
        e.preventDefault();
        flip();
      }
    });
  }

  window.addEventListener('resize', layout);
  layout();
  boot();
})();
