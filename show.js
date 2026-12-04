/* Show on a screen: the page a TV, a laptop or a bandmate's phone opens
 * (show.html), and the Google Cast receiver (cast.html). One script for both.
 *
 * The phone that started the show is the only one that says the song. This
 * page hears it on the private Realtime channel show:<secret> (migration 0426
 * says who may hear and say what), and says only that a screen is here.
 *
 * Where the secret comes from:
 *   - show.html#<secret>, from the QR on the phone (after #, so no server
 *     ever sees it);
 *   - the six-digit code typed here, traded for the secret by show_join,
 *     which counts wrong codes;
 *   - cast.html: the phone hands it over on Cast's own message channel.
 *
 * Plain and light, no framework: TVs and Chromecasts are weak. Nothing is
 * stored, no cookie is set, and nothing is fetched from anywhere but
 * CoLabRoom's own server (the Cast receiver also loads Google's receiver
 * library, which the Cast device requires).
 */
(function () {
  'use strict';

  // Public client values, the same ones every app build carries
  // (lib/app/beta_config.dart): row level security and 0426's policies, not
  // secrecy, protect what they reach.
  var SUPABASE_URL = 'https://gzcoclsfvazfhcheefhz.supabase.co';
  var SUPABASE_KEY = 'sb_publishable_4f7LPgcNnVyR0STyCSA7FQ_oTymmgvi';

  // How long a screen waits for a phone that went quiet before it goes back
  // to the code: long enough for a phone to lose its signal and find it.
  var PHONE_GONE_AFTER_MS = 3 * 60 * 1000;
  // Phoenix's own heartbeat, as Supabase's clients send it.
  var HEARTBEAT_MS = 25000;
  var SECRET = /^[0-9a-f]{64}$/;

  var MARK = '<svg viewBox="0 0 32 32" aria-hidden="true"><path d="M23.5 9.5A10 10 0 1 0 23.5 22.5" fill="none" stroke="#3AD3FF" stroke-width="4.2" stroke-linecap="round"/><path d="M13 11.2v9.6l8-4.8z" fill="#3AD3FF"/></svg>';

  // ---------------------------------------------------------------------
  // The view: the song, by line, the line being played lit
  // ---------------------------------------------------------------------

  function el(tag, cls, text) {
    var node = document.createElement(tag);
    if (cls) node.className = cls;
    if (text != null) node.textContent = text;
    return node;
  }

  // A line's words with each chord at its character, as zero-width anchors
  // so the words keep their own spacing ("no odd gaps").
  function lineNode(line) {
    var node = el('div', 'ln');
    var text = String(line.t || '');
    // A part played with nobody singing (k: 1): its chords in order and the
    // repeat after them, drawn as chords, never as words.
    if (line.k === 1) {
      node.classList.add('alone');
      text.split(/\s+/).forEach(function (chord) {
        if (!chord) return;
        node.appendChild(el('b', /^\u00d7\d+$/.test(chord) ? 'x' : null, chord));
        node.appendChild(document.createTextNode(' '));
      });
      if (!node.firstChild) node.innerHTML = '&nbsp;';
      return node;
    }
    var chords = Array.isArray(line.c) ? line.c.slice() : [];
    chords.sort(function (a, b) { return a[0] - b[0]; });
    if (chords.length) node.classList.add('chords');
    var at = 0;
    chords.forEach(function (chord) {
      var to = Math.max(at, Math.min(text.length, chord[0] | 0));
      if (to > at) node.appendChild(document.createTextNode(text.slice(at, to)));
      var anchor = el('span', 'a');
      anchor.appendChild(el('b', null, String(chord[1] || '')));
      node.appendChild(anchor);
      at = to;
    });
    node.appendChild(document.createTextNode(text.slice(at) || (chords.length ? ' ' : '')));
    if (!text && !chords.length) node.innerHTML = '&nbsp;';
    return node;
  }

  function state(d) {
    if (d < -1) return 'past';
    if (d === -1) return 'just';
    if (d === 0) return 'now';
    if (d <= 2) return 'next';
    if (d <= 4) return 'later';
    return 'far';
  }

  function View(root) {
    this.root = root;
    this.col = root.querySelector('.col');
    this.lines = [];
    this.parts = [];
    this.now = -1;
    this.progress = null;
  }

  View.prototype.song = function (song) {
    var col = this.col;
    col.textContent = '';
    this.lines = [];
    this.parts = [];
    var self = this;
    (song.parts || []).forEach(function (part) {
      var first = self.lines.length;
      if (part.n) {
        var label = el('div', 'part', part.n);
        col.appendChild(label);
        self.parts.push({ node: label, first: first });
      }
      (part.l || []).forEach(function (line) {
        var node = lineNode(line);
        node.dataset.i = String(self.lines.length);
        col.appendChild(node);
        self.lines.push(node);
      });
    });
    var top = document.querySelector('.top');
    if (top) {
      top.querySelector('.t').textContent = song.title || '';
      var bits = [];
      if (song.key) bits.push('Key of ' + song.key);
      if (song.tempo) bits.push(song.tempo + ' bpm');
      top.querySelector('.k').textContent = bits.join(' · ');
    }
    document.title = song.title ? song.title + ' · CoLabRoom' : 'CoLabRoom';
    var now = this.now;
    this.now = -1;
    this.at({ line: Math.max(0, now), p: this.progress });
    this.keepChordsIn();
    var view = this;
    if (document.fonts && document.fonts.ready) {
      document.fonts.ready.then(function () { view.keepChordsIn(); });
    }
  };

  // Each chord over the words kept inside its line: a chord after the last
  // word, or wider than the word under it, at the end of a row is moved in
  // rather than drawn past the screen's edge.
  View.prototype.keepChordsIn = function () {
    var lines = this.col.querySelectorAll('.ln.chords');
    for (var i = 0; i < lines.length; i++) {
      var line = lines[i];
      var chords = line.querySelectorAll('.a b');
      if (!chords.length) continue;
      for (var c = 0; c < chords.length; c++) chords[c].style.left = '';
      var box = line.getBoundingClientRect();
      var right = box.right - (parseFloat(getComputedStyle(line).paddingRight) || 0);
      for (var j = 0; j < chords.length; j++) {
        var over = chords[j].getBoundingClientRect().right - right;
        if (over > 0) chords[j].style.left = (-Math.ceil(over)) + 'px';
      }
    }
  };

  // Lights the line being played and puts it a third of the way down.
  View.prototype.at = function (place) {
    var lines = this.lines;
    if (!lines.length) return;
    var now = Math.max(0, Math.min(lines.length - 1, place.line | 0));
    for (var i = 0; i < lines.length; i++) {
      lines[i].className = lines[i].className.replace(/\b(past|just|now|next|later|far)\b/g, '').trim() + ' ' + state(i - now);
      var prog = lines[i].querySelector('.prog');
      if (i !== now && prog) prog.remove();
    }
    this.parts.forEach(function (part) {
      var s = state(part.first - now);
      part.node.className = 'part ' + (s === 'now' ? 'next' : s);
    });
    var line = lines[now];
    var bar = line.querySelector('.prog');
    if (place.p != null) {
      if (bar) bar.remove();
      var width = 0;
      var range = document.createRange();
      range.selectNodeContents(line);
      var rects = range.getClientRects();
      if (rects.length) {
        // The words' own width: from where they start to where the last of them ends.
        var left = Infinity, right = 0;
        for (var r = 0; r < rects.length; r++) {
          if (rects[r].width) { left = Math.min(left, rects[r].left); right = Math.max(right, rects[r].right); }
        }
        width = isFinite(left) ? right - left : 0;
      }
      if (!bar) bar = el('i', 'prog');
      line.appendChild(bar);
      bar.style.width = Math.max(0, Math.round(width * Math.max(0, Math.min(1, place.p)))) + 'px';
    } else if (bar) {
      bar.remove();
    }
    this.progress = place.p;
    if (now !== this.now) {
      this.now = now;
      this.place();
    }
  };

  View.prototype.place = function () {
    var line = this.lines[this.now];
    if (!line) return;
    var stand = this.root.getBoundingClientRect();
    var y = stand.height * (window.innerWidth >= 700 ? 0.29 : 0.3);
    this.col.style.transform = 'translateY(' + Math.round(y - line.offsetTop) + 'px)';
  };

  // ---------------------------------------------------------------------
  // The live link: Supabase Realtime's own protocol (Phoenix, vsn 1.0.0),
  // the few messages a screen needs, written out so a TV loads no library.
  // ---------------------------------------------------------------------

  function Link(secret, handlers) {
    this.secret = secret;
    this.on = handlers;
    this.ref = 0;
    this.joinRef = null;
    this.ws = null;
    this.beat = null;
    this.closed = false;
    this.tries = 0;
    this.phones = {};
  }

  Link.prototype.topic = function () { return 'realtime:show:' + this.secret; };

  Link.prototype.send = function (topic, event, payload, joinRef) {
    if (!this.ws || this.ws.readyState !== 1) return;
    this.ref += 1;
    this.ws.send(JSON.stringify({ topic: topic, event: event, payload: payload, ref: String(this.ref), join_ref: joinRef || null }));
    return String(this.ref);
  };

  Link.prototype.open = function () {
    var self = this;
    if (self.closed) return;
    var url = SUPABASE_URL.replace(/^http/, 'ws') + '/realtime/v1/websocket?apikey=' + encodeURIComponent(SUPABASE_KEY) + '&vsn=1.0.0';
    var ws = new WebSocket(url);
    self.ws = ws;
    ws.onopen = function () {
      self.tries = 0;
      self.joinRef = self.send(self.topic(), 'phx_join', {
        config: { broadcast: { ack: false, self: false }, presence: { key: '', enabled: true }, postgres_changes: [], private: true }
      });
      clearInterval(self.beat);
      self.beat = setInterval(function () { self.send('phoenix', 'heartbeat', {}); }, HEARTBEAT_MS);
    };
    ws.onmessage = function (e) {
      var msg;
      try { msg = JSON.parse(e.data); } catch (_) { return; }
      self.heard(msg);
    };
    ws.onclose = function () {
      clearInterval(self.beat);
      if (self.closed) return;
      // Back again, more slowly each time, up to half a minute.
      self.tries += 1;
      setTimeout(function () { self.open(); }, Math.min(30000, 1000 * Math.pow(2, self.tries)));
    };
    ws.onerror = function () { try { ws.close(); } catch (_) {} };
  };

  Link.prototype.heard = function (msg) {
    if (msg.topic !== this.topic()) return;
    var payload = msg.payload || {};
    if (msg.event === 'phx_reply' && msg.ref === this.joinRef) {
      if (payload.status === 'ok') {
        // Say this screen is here: how the phone knows to say the song.
        this.send(this.topic(), 'presence', { type: 'presence', event: 'track', payload: { role: 'screen' } }, this.joinRef);
        this.on.joined();
      } else {
        // Refused: the show has ended, or the secret is not one.
        this.on.refused();
      }
      return;
    }
    if (msg.event === 'broadcast' && payload.type === 'broadcast') {
      this.on.message(payload.event, payload.payload || {});
      return;
    }
    if (msg.event === 'presence_state') {
      this.phones = {};
      this.presence(payload, null);
      return;
    }
    if (msg.event === 'presence_diff') {
      this.presence(payload.joins || {}, payload.leaves || {});
      return;
    }
    if (msg.event === 'phx_error' || msg.event === 'phx_close') {
      if (this.ws) { try { this.ws.close(); } catch (_) {} }
    }
  };

  // Whether the phone is still here, from who says they are.
  Link.prototype.presence = function (joins, leaves) {
    var self = this;
    Object.keys(joins || {}).forEach(function (key) {
      (joins[key].metas || []).forEach(function (meta) { if (meta.role === 'phone') self.phones[key] = true; });
    });
    Object.keys(leaves || {}).forEach(function (key) {
      (leaves[key].metas || []).forEach(function (meta) { if (meta.role === 'phone') delete self.phones[key]; });
    });
    this.on.phone(Object.keys(this.phones).length > 0);
  };

  Link.prototype.close = function () {
    this.closed = true;
    clearInterval(this.beat);
    if (this.ws) {
      this.send(this.topic(), 'phx_leave', {}, this.joinRef);
      try { this.ws.close(); } catch (_) {}
    }
  };

  // ---------------------------------------------------------------------
  // The page
  // ---------------------------------------------------------------------

  function Page(mode) {
    this.mode = mode; // 'browser' or 'cast'
    this.view = new View(document.querySelector('.stand'));
    this.link = null;
    this.endsAt = null;
    this.endTimer = null;
    this.goneTimer = null;
    this.onEnd = null;
  }

  Page.prototype.say = function (words) {
    var said = document.querySelector('.said');
    if (said) said.textContent = words || '';
  };

  Page.prototype.showCode = function (words) {
    document.body.classList.remove('live', 'away');
    if (this.mode === 'browser') {
      document.body.classList.add('code');
      this.say(words);
      var input = document.querySelector('.boxes input');
      if (input) { input.value = ''; drawBoxes(''); input.focus(); }
    }
  };

  Page.prototype.join = function (secret) {
    var self = this;
    if (!SECRET.test(secret)) { self.showCode(''); return; }
    // Said twice (the phone repeats itself until the TV answers): one link.
    if (self.link && self.link.secret === secret) return;
    if (self.link) self.link.close();
    document.body.classList.remove('code');
    self.link = new Link(secret, {
      joined: function () {},
      refused: function () { self.end('That show has ended'); },
      message: function (event, payload) { self.heard(event, payload); },
      phone: function (here) {
        clearTimeout(self.goneTimer);
        document.body.classList.toggle('away', !here && document.body.classList.contains('live'));
        if (!here) self.goneTimer = setTimeout(function () { self.end(''); }, PHONE_GONE_AFTER_MS);
      }
    });
    self.link.open();
  };

  Page.prototype.heard = function (event, payload) {
    if (event === 'song') {
      document.body.classList.add('live');
      document.body.classList.remove('code');
      document.body.classList.toggle('words-only', !!payload.words_only);
      this.view.song(payload);
      this.until(payload.ends_at);
    } else if (event === 'at') {
      document.body.classList.toggle('words-only', !!payload.words_only);
      this.view.at(payload);
      this.until(payload.ends_at);
    } else if (event === 'end') {
      this.end('');
    }
  };

  // The server's end: a screen leaves by itself then, whatever it heard.
  Page.prototype.until = function (endsAt) {
    var self = this;
    if (!endsAt || endsAt === self.endsAt) return;
    self.endsAt = endsAt;
    clearTimeout(self.endTimer);
    var left = Date.parse(endsAt) - Date.now();
    if (isFinite(left)) self.endTimer = setTimeout(function () { self.end(''); }, Math.max(0, Math.min(left, 2147483000)));
  };

  Page.prototype.end = function (words) {
    clearTimeout(this.endTimer);
    clearTimeout(this.goneTimer);
    if (this.link) { this.link.close(); this.link = null; }
    this.endsAt = null;
    this.view.col.textContent = '';
    this.view.lines = [];
    this.view.parts = [];
    this.view.now = -1;
    if (this.mode === 'browser' && location.hash) history.replaceState(null, '', location.pathname + location.search);
    this.showCode(words);
    if (this.onEnd) this.onEnd();
  };

  // ---------------------------------------------------------------------
  // The code, typed once
  // ---------------------------------------------------------------------

  function drawBoxes(digits) {
    var boxes = document.querySelectorAll('.box');
    for (var i = 0; i < boxes.length; i++) {
      boxes[i].textContent = digits[i] || '';
      boxes[i].classList.toggle('on', i === Math.min(digits.length, boxes.length - 1) && digits.length < boxes.length);
    }
  }

  function trade(code) {
    return fetch(SUPABASE_URL + '/rest/v1/rpc/show_join', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', apikey: SUPABASE_KEY },
      body: JSON.stringify({ in_code: code }),
      credentials: 'omit',
      cache: 'no-store'
    }).then(function (r) {
      if (!r.ok) throw new Error('show_join ' + r.status);
      return r.json();
    });
  }

  function wireCode(page) {
    var input = document.querySelector('.boxes input');
    if (!input) return;
    var busy = false;
    input.addEventListener('input', function () {
      var digits = input.value.replace(/[^0-9]/g, '').slice(0, 6);
      input.value = digits;
      drawBoxes(digits);
      if (digits.length) page.say('');
      if (digits.length < 6 || busy) return;
      busy = true;
      trade(digits).then(function (answer) {
        busy = false;
        if (answer && answer.ok && SECRET.test(answer.secret)) {
          page.join(answer.secret);
        } else if (answer && answer.reason === 'wait') {
          page.showCode('Too many tries. Try again in a few minutes');
        } else {
          page.showCode('That code is not showing anything');
        }
      }).catch(function () {
        busy = false;
        page.showCode('No connection. Check the internet and try again');
      });
    });
    // A TV remote's OK, or a click anywhere, puts the typing back.
    document.addEventListener('keydown', function (e) {
      if (document.body.classList.contains('code') && document.activeElement !== input) input.focus();
      if (e.key === 'Backspace' && document.activeElement !== input) {
        input.value = input.value.slice(0, -1);
        drawBoxes(input.value);
      }
    });
    document.addEventListener('click', function () {
      if (document.body.classList.contains('code')) input.focus();
    });
  }

  function addMark() {
    var mark = document.querySelector('.mark');
    if (mark && !mark.firstChild) mark.innerHTML = MARK + '<span>CoLab<span class="room">Room</span></span>';
  }

  var started = null;
  window.ShowPage = {
    // show.html: the code, or the secret from the address.
    browser: function () {
      addMark();
      var page = started = new Page('browser');
      wireCode(page);
      window.addEventListener('resize', function () { page.view.keepChordsIn(); page.view.place(); });
      var secret = (location.hash || '').replace(/^#/, '').toLowerCase();
      if (SECRET.test(secret)) page.join(secret); else page.showCode('');
      window.addEventListener('hashchange', function () {
        var next = (location.hash || '').replace(/^#/, '').toLowerCase();
        if (SECRET.test(next)) page.join(next);
      });
      return page;
    },
    // cast.html: the secret arrives from the phone.
    cast: function () {
      addMark();
      var page = started = new Page('cast');
      window.addEventListener('resize', function () { page.view.keepChordsIn(); page.view.place(); });
      return page;
    },
    // For the render check (tools/show_page): draw a song without a link.
    preview: function (song, place, wide) {
      addMark();
      var page = started || new Page('browser');
      started = page;
      document.body.classList.remove('code');
      page.heard('song', song);
      page.heard('at', place);
      return page;
    }
  };
})();
