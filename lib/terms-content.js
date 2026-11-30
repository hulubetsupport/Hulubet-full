(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.HuluTerms = factory();
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  function esc(s) {
    return String(s ?? '').replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }

  function nVal(v, fallback) {
    var n = Number(v);
    return Number.isFinite(n) ? n : fallback;
  }

  function buildBilingualMessages(opts) {
    var o = opts || {};
    var wagerMult = nVal(o.wagerReqMult, 50);
    var wagerLeft = Math.max(0, nVal(o.wagerLeft, 0));
    var oddReq = nVal(o.depositOddReq, 5);
    var oddsLeft = Math.max(0, nVal(o.depositOddsLeft, 0));

    return {
      firstDepositRequiredToast:
        'First deposit required before withdrawal. | ገንዘብ ከማውጣትዎ በፊት የመጀመሪያ ተቀማጭ (Deposit) ማድረግ ግዴታ ነው።',
      wageringToast:
        'Bonus play requires ' + wagerMult + 'x wagering (' + wagerLeft.toFixed(2) + ' ETB left) before withdrawing. | በቦነስ ለማውጣት ' + wagerMult + 'x ውርርድ (' + wagerLeft.toFixed(2) + ' ETB ቀሪ) መጨረስ እና የመጀመሪያ ተቀማጭ ማድረግ ያስፈልጋል።',
      depositOddsToast:
        'Deposited funds require playing ' + oddReq + ' odds (' + oddsLeft.toFixed(2) + ' odds left) before withdrawing. | ያስገቡትን ገንዘብ ለማውጣት ' + oddReq + ' ኦድ (' + oddsLeft.toFixed(2) + ' ኦድ ቀሪ) መጫወት ያስፈልጋል።',
      seeMoreLabel: 'See more details · ዝርዝር ይመልከቱ'
    };
  }

  function getTermsSections(opts) {
    var o = opts || {};
    var wagerMult = nVal(o.wagerReqMult, 50);
    var oddReq = nVal(o.depositOddReq, 5);
    var fdbMin = nVal(o.firstDepBonusMin, 300);
    var fdbPct = nVal(o.firstDepBonusPct, 20);
    var minDep = nVal(o.minDep, 100);
    var minWd = nVal(o.minWd, 100);

    return [
      {
        id: 'first-deposit',
        icon: 'fa-solid fa-shield-halved',
        accent: '#00f076',
        titleEn: '1. First Deposit Requirement',
        titleAm: '1. የመጀመሪያ ተቀማጭ (First Deposit) ግዴታ',
        en: [
          'Every player — including accounts playing with welcome, spin, cashback, or promo bonus credit — must complete at least one approved deposit (min ' + minDep + ' ETB) before any withdrawal can be submitted or approved.',
          'Withdrawals requested without a completed first deposit are automatically blocked and flagged for review.'
        ],
        am: [
          'ሁሉም ተጫዋቾች (በእንኳን ደህና መጡ ቦነስ፣ በLucky Spin፣ በCashback ወይም በPromo ኮድ የሚጫወቱትን ጨምሮ) ገንዘብ ከማውጣታቸው በፊት ቢያንስ አንድ የጸደቀ የመጀመሪያ ተቀማጭ (ዝቅተኛው ' + minDep + ' ብር) ማድረግ ግዴታ ነው።',
          'የመጀመሪያ ተቀማጭ ሳይደረግ የሚጠየቁ የገንዘብ ማውጣት ጥያቄዎች በሲስተሙ ይታገዳሉ እና አይፈቀዱም።'
        ]
      },
      {
        id: 'wagering',
        icon: 'fa-solid fa-rotate',
        accent: '#f5b400',
        titleEn: '2. Wagering Rule (' + wagerMult + 'x Bonus & ' + oddReq + ' Odds)',
        titleAm: '2. የውርርድ ደንብ (' + wagerMult + 'x ቦነስ እና ' + oddReq + ' ኦድ)',
        en: [
          'Bonus-only wagering: Welcome bonus, Lucky Spin, Cashback, Referral, and Promo bonuses carry a ' + wagerMult + 'x wagering requirement (currently ' + wagerMult + 'x active) plus a completed first deposit.',
          'Depositor play order: When you deposit real money while holding bonus credit, your bets use bonus credit first, and after your first deposit you must play through at least ' + oddReq + ' total odds before cashout.'
        ],
        am: [
          'የቦነስ ውርርድ መስፈርት፡ የእንኳን ደህና መጡ ቦነስ፣ Lucky Spin፣ Cashback፣ የጓደኛ ግብዣ እና Promo ቦነሶች ' + wagerMult + 'x የውርርድ ግዴታ (አሁን የሚሰራው ' + wagerMult + 'x) እና የተሟላ የመጀመሪያ ተቀማጭ ያስፈልጋቸዋል።',
          'ተቀማጭ ካደረጉ በኋላ ቦነስ ካለዎት መጀመሪያ ቦነሱ ጥቅም ላይ ይውላል፤ ገንዘብ ለማውጣትም ቢያንስ ' + oddReq + ' ኦድ (Odds) መጫወት ያስፈልጋል።'
        ]
      },
      {
        id: 'bonus',
        icon: 'fa-solid fa-gift',
        accent: '#fb923c',
        titleEn: '3. Bonus & Referral Terms',
        titleAm: '3. የቦነስ እና የግብዣ ደንቦች',
        en: [
          'First Deposit Bonus: Deposit ' + fdbMin + '+ ETB on your very first deposit to receive +' + fdbPct + '% bonus credit (' + wagerMult + 'x wagering applies).',
          'Invite Bonus: You earn 10 ETB referral bonus only after your invited friend completes their first approved deposit.',
          'Abuse, duplicate bank references, or multi-accounting results in bonus forfeiture.'
        ],
        am: [
          'የመጀመሪያ ተቀማጭ ቦነስ፡ በመጀመሪያ ተቀማጭዎ ' + fdbMin + ' ብር ወይም ከዚያ በላይ ሲያስገቡ +' + fdbPct + '% ተጨማሪ ቦነስ (' + wagerMult + 'x ውርርድ) ያገኛሉ።',
          'የጓደኛ ግብዣ ቦነስ፡ የጋበዙት ሰው የመጀመሪያ ተቀማጭ ሲፈጽም ብቻ 10 ብር ቦነስ ይገባልዎታል።',
          'የተደጋገመ የባንክ ሪፈረንስ ወይም ከአንድ በላይ አካውንት መጠቀም ቦነሱን ያሳጣል።'
        ]
      },
      {
        id: 'withdrawal',
        icon: 'fa-solid fa-money-bill-transfer',
        accent: '#00d2ff',
        titleEn: '4. Withdrawal & Verification Rules',
        titleAm: '4. የገንዘብ ማውጣት እና ማረጋገጫ ደንቦች',
        en: [
          'Minimum withdrawal is ' + minWd + ' ETB via Telebirr or CBE.',
          'You must enter the exact First Name registered on your Telebirr or CBE account for automated SMS payout verification.',
          'Deposits above automatic limits or flagged accounts may undergo manual cashier review.'
        ],
        am: [
          'በTelebirr ወይም በCBE ዝቅተኛው የማውጣት መጠን ' + minWd + ' ብር ነው።',
          'ክፍያው በአውቶማቲክ SMS እንዲረጋገጥ በTelebirr ወይም CBE አካውንትዎ ላይ ያለውን ትክክለኛ የመጀመሪያ ስም (First Name) ማስገባት አለብዎት።',
          'ከፍተኛ መጠን ያላቸው ወይም ምልክት የተደረገባቸው ጥያቄዎች በካሺየር በእጅ ሊረጋገጡ ይችላሉ።'
        ]
      }
    ];
  }

  function renderTermsHtml(opts, langMode) {
    var mode = langMode === 'en' || langMode === 'am' ? langMode : 'both';
    var sections = getTermsSections(opts);
    return sections.map(function (sec) {
      var showEn = mode === 'both' || mode === 'en';
      var showAm = mode === 'both' || mode === 'am';
      var enHtml = showEn
        ? '<div class="terms-lang-block"><span class="terms-lang-tag">ENGLISH</span><ul class="terms-list">' +
          sec.en.map(function (p) { return '<li>' + esc(p) + '</li>'; }).join('') +
          '</ul></div>'
        : '';
      var amHtml = showAm
        ? '<div class="terms-lang-block terms-lang-am"><span class="terms-lang-tag terms-lang-tag-am">አማርኛ</span><ul class="terms-list">' +
          sec.am.map(function (p) { return '<li>' + esc(p) + '</li>'; }).join('') +
          '</ul></div>'
        : '';

      return (
        '<section id="terms-sec-' + esc(sec.id) + '" class="terms-card">' +
          '<div class="terms-card-head">' +
            '<div class="terms-card-ico" style="color:' + esc(sec.accent) + ';border-color:' + esc(sec.accent) + '44;background:' + esc(sec.accent) + '18;">' +
              '<i class="' + esc(sec.icon) + '"></i>' +
            '</div>' +
            '<div>' +
              (showEn ? '<div class="terms-card-title">' + esc(sec.titleEn) + '</div>' : '') +
              (showAm ? '<div class="terms-card-title-am">' + esc(sec.titleAm) + '</div>' : '') +
            '</div>' +
          '</div>' +
          enHtml + amHtml +
        '</section>'
      );
    }).join('');
  }

  return {
    buildBilingualMessages: buildBilingualMessages,
    getTermsSections: getTermsSections,
    renderTermsHtml: renderTermsHtml
  };
});
