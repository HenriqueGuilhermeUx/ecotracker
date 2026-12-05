/*! EcoTracker Checkout Verde — widget embutível (sem dependências)
 *
 * Uso mais simples (auto-montagem):
 *   <div data-ecotracker-checkout data-public-key="eco_pk_..." data-weight-kg="1.2"
 *        data-origin-cep="01310-100" data-destination-cep="30140-071"></div>
 *   <script src="https://SEU-FRONT/checkout-verde.js" async></script>
 *
 * Uso programático:
 *   const widget = EcoCheckoutVerde.mount("#eco", { publicKey, weightKg, originCep, destinationCep,
 *     onChange: (state) => console.log(state.selected, state.priceBrl, state.quoteToken) });
 *   widget.update({ destinationCep: "88010-000" });
 *
 * Quando o cliente marca a opção, o widget grava o quoteToken em um <input hidden
 * name="ecotracker_offset_token"> dentro do <form> mais próximo. O servidor da loja
 * confirma depois do pagamento chamando POST /api/checkout-offset/v1/commit com a
 * chave secreta (nunca exponha a eco_sk_ no navegador).
 */
(function (global) {
  "use strict";
  if (global.EcoCheckoutVerde) return;

  var DEFAULT_API = (function () {
    var current = document.currentScript && document.currentScript.getAttribute("data-api-url");
    return current || "https://ecotracker-api-cik7.onrender.com";
  })();

  var brl = function (value) {
    return Number(value).toLocaleString("pt-BR", { style: "currency", currency: "BRL" });
  };
  var kg = function (value) {
    var n = Number(value);
    return n < 1 ? Math.round(n * 1000) + " g" : n.toLocaleString("pt-BR", { maximumFractionDigits: 2 }) + " kg";
  };

  var STYLE = [
    ":host{all:initial;display:block;font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif;color:#14281d}",
    ".box{border:1px solid #cfe5d3;background:#f4faf5;border-radius:12px;padding:12px 14px;display:flex;gap:12px;align-items:flex-start}",
    ".box.on{border-color:#16a34a;background:#ecfdf3}",
    "input[type=checkbox]{width:20px;height:20px;margin:2px 0 0;accent-color:#16a34a;cursor:pointer;flex:none}",
    ".main{flex:1;min-width:0}",
    ".title{font-weight:600;font-size:14px;line-height:1.35}",
    ".price{color:#15803d;white-space:nowrap}",
    ".sub{font-size:12px;color:#4b6355;margin-top:4px;line-height:1.4}",
    ".row{display:flex;gap:8px;align-items:center;margin-top:8px;flex-wrap:wrap}",
    "button.mult{font:inherit;font-size:12px;border:1px solid #b7d8bf;background:#fff;border-radius:999px;padding:3px 10px;cursor:pointer;color:#14532d}",
    "button.mult[aria-pressed=true]{background:#16a34a;border-color:#16a34a;color:#fff}",
    "a{color:#15803d;font-size:12px}",
    ".err{font-size:12px;color:#9a3412}",
    ".tag{font-size:10px;font-weight:700;letter-spacing:.04em;background:#fef3c7;color:#92400e;border-radius:6px;padding:1px 6px;margin-left:6px}",
    ".skeleton{height:14px;width:60%;background:#e2efe5;border-radius:6px}",
  ].join("");

  function Widget(host, options) {
    this.host = host;
    this.options = Object.assign({ apiUrl: DEFAULT_API, multipliers: [1, 2], selected: false }, options || {});
    this.state = { loading: true, selected: !!this.options.selected, multiplier: 1, quote: null, error: null };
    this.root = host.attachShadow ? host.attachShadow({ mode: "open" }) : host;
    this._timer = null;
    this._seq = 0;
    this.render();
    this.refresh();
  }

  Widget.prototype.params = function () {
    var o = this.options;
    var body = { publicKey: o.publicKey, weightKg: Number(o.weightKg), multiplier: this.state.multiplier };
    ["distanceKm", "originCep", "destinationCep", "mode", "lastMileKm", "extraKgCO2e", "origin", "destination"].forEach(function (k) {
      if (o[k] !== undefined && o[k] !== null && o[k] !== "") body[k] = o[k];
    });
    return body;
  };

  Widget.prototype.refresh = function () {
    var self = this;
    clearTimeout(this._timer);
    this._timer = setTimeout(function () {
      var seq = ++self._seq;
      self.state.loading = true;
      self.render();
      // text/plain evita preflight de CORS no domínio do lojista.
      fetch(self.options.apiUrl.replace(/\/$/, "") + "/api/checkout-offset/v1/quote", {
        method: "POST",
        headers: { "Content-Type": "text/plain;charset=UTF-8" },
        body: JSON.stringify(self.params()),
      })
        .then(function (r) { return r.json().then(function (j) { if (!r.ok) throw new Error(j.error || "Falha na cotação"); return j; }); })
        .then(function (quote) {
          if (seq !== self._seq) return;
          self.state.quote = quote;
          self.state.error = null;
        })
        .catch(function (error) {
          if (seq !== self._seq) return;
          self.state.quote = null;
          self.state.error = error.message;
        })
        .then(function () {
          if (seq !== self._seq) return;
          self.state.loading = false;
          self.render();
          self.emit();
        });
    }, 250);
  };

  Widget.prototype.update = function (patch) {
    Object.assign(this.options, patch || {});
    this.refresh();
  };

  Widget.prototype.getState = function () {
    var q = this.state.quote;
    return {
      selected: this.state.selected && !!q,
      priceBrl: q ? q.priceBrl : 0,
      ecotUnits: q ? q.ecotUnits : 0,
      kgCO2e: q ? q.kgCO2e : 0,
      multiplier: this.state.multiplier,
      quoteToken: this.state.selected && q ? q.quoteToken : null,
      expiresAt: q ? q.expiresAt : null,
    };
  };

  Widget.prototype.emit = function () {
    var state = this.getState();
    var form = this.host.closest && this.host.closest("form");
    if (form) {
      var input = form.querySelector('input[name="ecotracker_offset_token"]');
      if (!input) {
        input = document.createElement("input");
        input.type = "hidden";
        input.name = "ecotracker_offset_token";
        form.appendChild(input);
      }
      input.value = state.quoteToken || "";
    }
    if (typeof this.options.onChange === "function") this.options.onChange(state);
    this.host.dispatchEvent(new CustomEvent("ecotracker:offset-change", { detail: state, bubbles: true }));
  };

  Widget.prototype.render = function () {
    var self = this;
    var s = this.state;
    var q = s.quote;
    var root = this.root;
    var html = "<style>" + STYLE + "</style>";
    if (s.error && !q) {
      html += '<div class="box"><div class="main"><div class="err">Compensação de carbono indisponível no momento.</div></div></div>';
      root.innerHTML = html;
      return;
    }
    var title = q ? q.claim.label : "Compensar a emissão desta entrega";
    html += '<label class="box' + (s.selected ? " on" : "") + '">';
    html += '<input type="checkbox" ' + (s.selected ? "checked " : "") + (q ? "" : "disabled ") + 'aria-describedby="eco-sub">';
    html += '<div class="main">';
    if (s.loading && !q) {
      html += '<div class="skeleton"></div>';
    } else if (q) {
      html += '<div class="title">' + escapeHtml(title) + ' <span class="price">+ ' + brl(q.priceBrl) + "</span>" +
        (q.mode === "sandbox" ? '<span class="tag">TESTE</span>' : "") + "</div>";
      html += '<div class="sub" id="eco-sub">Estimativa de ' + kg(q.kgCO2e) + " de CO₂e no transporte · " +
        q.ecotUnits + " ECOT (1 ECOT = 1 kg CO₂e) com lastro em projeto ambiental identificado.</div>";
      if (this.options.multipliers.length > 1) {
        html += '<div class="row">';
        this.options.multipliers.forEach(function (m) {
          html += '<button type="button" class="mult" data-m="' + m + '" aria-pressed="' + (s.multiplier === m) + '">' +
            (m === 1 ? "Só a entrega" : m + "× impacto") + "</button>";
        });
        html += '<a href="https://ecotracker.com.br/checkout-verde" target="_blank" rel="noopener">Como calculamos?</a></div>';
      }
    }
    html += "</div></label>";
    root.innerHTML = html;

    var checkbox = root.querySelector("input[type=checkbox]");
    if (checkbox) checkbox.addEventListener("change", function () { self.state.selected = checkbox.checked; self.render(); self.emit(); });
    Array.prototype.forEach.call(root.querySelectorAll("button.mult"), function (button) {
      button.addEventListener("click", function (event) {
        event.preventDefault();
        self.state.multiplier = Number(button.getAttribute("data-m"));
        self.state.selected = true;
        self.refresh();
      });
    });
  };

  function escapeHtml(value) {
    return String(value).replace(/[&<>"']/g, function (c) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c];
    });
  }

  function fromDataset(el) {
    var d = el.dataset;
    return {
      publicKey: d.publicKey,
      apiUrl: d.apiUrl || DEFAULT_API,
      weightKg: d.weightKg,
      distanceKm: d.distanceKm,
      originCep: d.originCep,
      destinationCep: d.destinationCep,
      mode: d.mode,
      extraKgCO2e: d.extraKgCo2e,
      selected: d.selected === "true",
    };
  }

  var api = {
    mount: function (target, options) {
      var el = typeof target === "string" ? document.querySelector(target) : target;
      if (!el) throw new Error("EcoCheckoutVerde: elemento não encontrado");
      if (el.__ecoWidget) { el.__ecoWidget.update(options); return el.__ecoWidget; }
      el.__ecoWidget = new Widget(el, options);
      return el.__ecoWidget;
    },
  };
  global.EcoCheckoutVerde = api;

  function autoMount() {
    Array.prototype.forEach.call(document.querySelectorAll("[data-ecotracker-checkout]"), function (el) {
      if (!el.__ecoWidget) api.mount(el, fromDataset(el));
    });
  }
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", autoMount);
  else autoMount();
})(window);
