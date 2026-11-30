// =========================================================================
// Site Data Loader — Satkhira Cyber Crime Alert Team
// =========================================================================

window.SiteData = (function () {
  const defaultGuides = [
    {
      topic: "মোবাইল নিরাপত্তা",
      date: "ডিসেম্বর ২০২৬",
      cover_url: "assets/og-preview.jpg",
      title: "অজানা অ্যাপ ও সন্দেহজনক অনুমতি থেকে সতর্ক থাকুন",
      content: "অপরিচিত ব্যক্তি বা গ্রুপে পাঠানো APK কিংবা অন্য কোনো অ্যাপ ইনস্টল করবেন না। বিশেষ করে পুরস্কার, চাকরি, বিয়ে বা সরকারি সুবিধার প্রলোভনে পাঠানো ফাইল যাচাই ছাড়া খুলবেন না।\n\nইনস্টল করা অ্যাপের Accessibility, Device Admin, SMS, Notification ও Contacts অনুমতি নিয়মিত পর্যালোচনা করুন। পরিচিত নয় এমন অ্যাপ এসব অনুমতি চাইলে তা দেবেন না; সন্দেহজনক অ্যাপ সরিয়ে ফেলুন।\n\nফোন ও অ্যাপ হালনাগাদ রাখুন, অ্যাপ কেবল বিশ্বস্ত উৎস থেকে নিন এবং কোনো অ্যাপ ইনস্টল করতে গিয়ে নিরাপত্তা সতর্কতা এলে তা উপেক্ষা করবেন না।"
    },
    {
      topic: "অ্যাকাউন্ট সুরক্ষা",
      date: "ডিসেম্বর ২০২৬",
      cover_url: "assets/og-preview.jpg",
      title: "সামাজিক যোগাযোগমাধ্যমের অ্যাকাউন্ট সুরক্ষিত রাখুন",
      content: "প্রতিটি গুরুত্বপূর্ণ অ্যাকাউন্টে আলাদা ও শক্তিশালী পাসওয়ার্ড ব্যবহার করুন। সম্ভব হলে পাসওয়ার্ড ম্যানেজার ব্যবহার করুন এবং দুই ধাপের যাচাইকরণ চালু রাখুন।\n\nকোনো ব্যক্তি বা প্রতিষ্ঠানের পরিচয় দিয়ে চাইলেও OTP, পাসওয়ার্ড, PIN বা রিকভারি কোড কাউকে দেবেন না। লগইন যাচাইয়ের নামে পাঠানো লিংকে ক্লিক না করে সরাসরি সংশ্লিষ্ট অ্যাপ বা ওয়েবসাইট খুলুন।\n\nঅ্যাকাউন্টের লগইন সতর্কতা ও সক্রিয় ডিভাইস পরীক্ষা করুন। অচেনা ডিভাইস থেকে লগআউট করে পাসওয়ার্ড পরিবর্তন করুন এবং রিকভারি ইমেইল ও ফোন নম্বর হালনাগাদ রাখুন।"
    },
    {
      topic: "প্রতারণা ও হয়রানি",
      date: "ডিসেম্বর ২০২৬",
      cover_url: "assets/og-preview.jpg",
      title: "অনলাইন ব্ল্যাকমেইল বা প্রতারণার শিকার হলে করণীয়",
      content: "ভয় দেখিয়ে টাকা বা আরও ব্যক্তিগত তথ্য চাইলে তাড়াহুড়ো করে সাড়া দেবেন না। টাকা পাঠানো বা একা বিষয়টি সামলানোর বদলে বিশ্বস্ত অভিভাবক, পরিবারের সদস্য বা সহায়তাকারীকে জানান।\n\nপ্রমাণ হিসেবে কথোপকথন, প্রোফাইল ও লিংকের ঠিকানা, ফোন নম্বর, লেনদেনের রসিদ এবং তারিখ-সময়সহ স্ক্রিনশট নিরাপদে সংরক্ষণ করুন। প্রমাণ মুছে ফেলবেন না এবং সন্দেহজনক লিংক বা ফাইল অন্যদের কাছে ছড়াবেন না।\n\nযে প্ল্যাটফর্মে ঘটনা ঘটেছে সেখানে অ্যাকাউন্টটি রিপোর্ট ও ব্লক করুন। আর্থিক লেনদেন হয়ে থাকলে দ্রুত সংশ্লিষ্ট ব্যাংক বা মোবাইল আর্থিক সেবা প্রদানকারীর সঙ্গে যোগাযোগ করুন এবং প্রয়োজন হলে স্থানীয় আইনশৃঙ্খলা বাহিনী বা বিশ্বস্ত সহায়তা সংস্থার পরামর্শ নিন।"
    }
  ];

  function normalizeGuides(guides) {
    const items = Array.isArray(guides) && guides.length ? guides : defaultGuides;
    return items.map((item) => ({
      ...item,
      cover_url: item.cover_url || "assets/og-preview.jpg"
    }));
  }

  async function loadAllData() {
    const cfg = window.SITE_CONFIG;
    const fallback = {
      ...cfg.FALLBACK_DATA,
      guides: normalizeGuides(cfg.FALLBACK_DATA.guides)
    };

    if (!cfg.DATA_SOURCE_URL || cfg.DATA_SOURCE_URL.trim() === "") {
      return fallback;
    }

    try {
      const requestUrl = new URL(cfg.DATA_SOURCE_URL, window.location.href);
      requestUrl.searchParams.set("t", Date.now().toString());

      const response = await fetch(requestUrl.toString(), {
        method: "GET",
        redirect: "follow"
      });

      if (!response.ok) {
        throw new Error(`HTTP ${response.status}`);
      }

      const json = await response.json();
      if (!json || typeof json !== "object" || json.status === "error") {
        throw new Error(json && json.message ? json.message : "The content service returned an invalid response.");
      }

      const settingsMap = { ...fallback.settings };
      if (Array.isArray(json.settings)) {
        json.settings.forEach((row) => {
          if (row.key && row.value) {
            settingsMap[row.key.trim()] = String(row.value).trim();
          }
        });
      }

      return {
        settings: settingsMap,
        gallery: Array.isArray(json.gallery) && json.gallery.length > 0 ? json.gallery : fallback.gallery,
        team: Array.isArray(json.team) && json.team.length > 0 ? json.team : fallback.team,
        notices: Array.isArray(json.notices) && json.notices.length > 0 ? json.notices : fallback.notices,
        guides: normalizeGuides(json.guides)
      };
    } catch (err) {
      console.error("Site data load error:", err);
      return fallback;
    }
  }

  return {
    loadAllData,
    getDefaultGuides: () => defaultGuides
  };
})();