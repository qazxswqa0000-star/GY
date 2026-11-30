// =========================================================================
// Main UI & Interactive Logic — Satkhira Cyber Crime Alert Team
// =========================================================================

document.addEventListener("DOMContentLoaded", async () => {
  const loader = document.getElementById("portalLoader");
  const fallback = window.SITE_CONFIG.FALLBACK_DATA;
  const minDelay = new Promise((resolve) => setTimeout(resolve, 2000));
  let fallbackTimer;
  const timeoutFallback = new Promise((resolve) => {
    fallbackTimer = setTimeout(() => {
      console.warn("Site data load timed out after 10 seconds; using fallback data.");
      resolve(fallback);
    }, 10000);
  });
  const dataFetch = Promise.race([
    Promise.resolve()
      .then(() => window.SiteData.loadAllData())
      .catch((err) => {
        console.error("Site data load error:", err);
        return fallback;
      }),
    timeoutFallback
  ]).finally(() => clearTimeout(fallbackTimer));

  const [, data] = await Promise.all([minDelay, dataFetch]);
  const settings = data.settings;

  // 1. Apply loaded site settings
  applySiteSettings(settings);

  // 2. Render Notices, Gallery & Team
  renderNotices(data.notices);
  renderGallery(data.gallery, "all");
  renderGuides(data.guides);
  renderTeam(data.team);

  // 3. Setup Gallery Filter Buttons
  const filterBtns = document.querySelectorAll(".filter-btn");
  filterBtns.forEach((btn) => {
    btn.addEventListener("click", () => {
      filterBtns.forEach((b) => b.classList.remove("active"));
      btn.classList.add("active");
      const filterValue = btn.getAttribute("data-filter");
      renderGallery(data.gallery, filterValue);
    });
  });

  // 7. Mobile Navigation Toggle
  const menuToggle = document.getElementById("menuToggle");
  const navLinks = document.getElementById("navLinks");
  if (menuToggle && navLinks) {
    menuToggle.addEventListener("click", () => {
      navLinks.classList.toggle("open");
    });
    navLinks.querySelectorAll("a").forEach((link) => {
      link.addEventListener("click", () => navLinks.classList.remove("open"));
    });
  }

  // 8. Setup Confidential Report Form & Ticket Generator
  setupReportForm(settings);

  // 9. Gallery Modal Close Handlers
  const galleryModal = document.getElementById("galleryModal");
  const closeGalleryModalBtn = document.getElementById("galleryModalCloseBtn");
  const closeGalleryModal = () => {
    if (galleryModal) galleryModal.classList.add("hidden");
    document.body.classList.remove("modal-open");
  };
  if (closeGalleryModalBtn && galleryModal) {
    closeGalleryModalBtn.addEventListener("click", closeGalleryModal);
    galleryModal.addEventListener("click", (event) => {
      if (event.target === galleryModal) closeGalleryModal();
    });
    document.addEventListener("keydown", (event) => {
      if (event.key === "Escape" && !galleryModal.classList.contains("hidden")) {
        closeGalleryModal();
      }
    });
  }

  const guideReaderModal = document.getElementById("guideReaderModal");
  const closeGuideReaderBtn = document.getElementById("guideReaderCloseBtn");
  const closeGuideReader = () => {
    if (guideReaderModal) guideReaderModal.classList.add("hidden");
    document.body.classList.remove("modal-open");
  };
  if (closeGuideReaderBtn && guideReaderModal) {
    closeGuideReaderBtn.addEventListener("click", closeGuideReader);
    guideReaderModal.addEventListener("click", (event) => {
      if (event.target === guideReaderModal) closeGuideReader();
    });
    document.addEventListener("keydown", (event) => {
      if (event.key === "Escape" && !guideReaderModal.classList.contains("hidden")) {
        closeGuideReader();
      }
    });
  }

  const teamBioModal = document.getElementById("teamBioModal");
  const closeTeamBioBtn = document.getElementById("teamBioCloseBtn");
  const closeTeamBio = () => {
    if (teamBioModal) teamBioModal.classList.add("hidden");
    document.body.classList.remove("modal-open");
  };
  if (closeTeamBioBtn && teamBioModal) {
    closeTeamBioBtn.addEventListener("click", closeTeamBio);
    teamBioModal.addEventListener("click", (event) => {
      if (event.target === teamBioModal) closeTeamBio();
    });
    document.addEventListener("keydown", (event) => {
      if (event.key === "Escape" && !teamBioModal.classList.contains("hidden")) {
        closeTeamBio();
      }
    });
  }

  if (loader) {
    loader.classList.add("hide");
    setTimeout(() => loader.remove(), 500);
  }
  animateHeroStats();
});

function applySiteSettings(s) {
  const setText = (id, val) => {
    const el = document.getElementById(id);
    if (el && val) el.textContent = val;
  };

  setText("siteTitleBn", s.site_title_bn);
  setText("siteTitleEn", s.site_title_en);
  setText("siteEmailDisplay", s.email);
  setText("heroEyebrow", s.hero_eyebrow);
  setText("heroTitle", s.hero_title);
  setText("heroSubtitle", s.hero_subtitle);
  setText("statSolved", s.stat_solved);
  setText("statCampaigns", s.stat_campaigns);
  setText("statUpazilas", s.stat_upazilas);

  const logoImg = document.getElementById("siteLogoImg");
  if (logoImg && s.logo_url) {
    logoImg.src = s.logo_url;
  }

  const fbLink = document.getElementById("siteFbLink");
  if (fbLink && s.facebook_url) {
    fbLink.href = s.facebook_url;
  }
}

function renderNotices(notices) {
  const container = document.getElementById("noticeList");
  if (!container) return;

  const activeNotices = notices.filter(
    (n) => !n.active || String(n.active).toUpperCase() === "TRUE"
  );

  if (activeNotices.length === 0) {
    container.innerHTML = "<span>সর্বদা নিরাপদ পাসওয়ার্ড ও টু-ফ্যাক্টর অথেনটিকেশন ব্যবহার করুন।</span>";
    return;
  }

  container.innerHTML = activeNotices
    .map((n) => `<span>• ${escapeHtml(n.text)}</span>`)
    .join("");
}

function getCategoryLabel(cat) {
  const map = {
    operation: "বিশেষ অভিযান",
    seminar: "ক্যাম্পেইন ও সেমিনার",
    rescue: "ভুক্তভোগী সহায়তা"
  };
  return map[cat] || cat || "কার্যক্রম";
}

function renderGallery(items, filter) {
  const grid = document.getElementById("galleryGrid");
  if (!grid) return;

  const filtered =
    filter === "all"
      ? items
      : items.filter((item) => (item.category || "").toLowerCase() === filter);

  if (filtered.length === 0) {
    grid.innerHTML = `<p style="grid-column: 1/-1; color: #475569;">এই ক্যাটাগরিতে এখনো কোনো ছবি যুক্ত করা হয়নি।</p>`;
    return;
  }

  grid.innerHTML = filtered
    .map(
      (item, index) => `
      <article class="gallery-card" data-index="${index}" tabindex="0" role="button" aria-label="${escapeHtml(item.title || "বিস্তারিত দেখুন")}">
        <div class="gallery-thumb-wrap">
          <img
            src="${escapeHtml(item.image_url || "assets/logo-placeholder.svg")}"
            onerror="this.onerror=null; this.src='assets/logo-placeholder.svg';"
            alt="${escapeHtml(item.title)}"
            class="gallery-thumb"
            loading="lazy"
          />
          <span class="gallery-cat-pill">${escapeHtml(getCategoryLabel(item.category))}</span>
        </div>
        <div class="gallery-body">
          <div class="gallery-meta">${escapeHtml(item.date || "")} • ${escapeHtml(item.location || "সাতক্ষীরা")}</div>
          <h3>${escapeHtml(item.title || "")}</h3>
          <p>${escapeHtml(item.description || "")}</p>
          <button type="button" class="gallery-details-btn">বিস্তারিত পড়ুন</button>
        </div>
      </article>
    `
    )
    .join("");

  // Open the full gallery details when a card or its details button is activated.
  grid.querySelectorAll(".gallery-card").forEach((card, idx) => {
    card.addEventListener("click", (event) => {
      openGalleryModal(filtered[idx]);
    });
    card.addEventListener("keydown", (event) => {
      if ((event.key === "Enter" || event.key === " ") && event.target === card) {
        event.preventDefault();
        openGalleryModal(filtered[idx]);
      }
    });
  });
}

function getGallerySourceUrl(item) {
  const sourceUrl =
    String(item.source_url || "").trim() || String(item.link || "").trim();
  if (!sourceUrl) return "";

  try {
    const url = new URL(sourceUrl, window.location.href);
    return url.protocol === "http:" || url.protocol === "https:" ? url.href : "";
  } catch (error) {
    return "";
  }
}

function openGalleryModal(item) {
  const modal = document.getElementById("galleryModal");
  if (!modal || !item) return;

  const image = document.getElementById("galleryModalImage");
  image.src = item.image_url || "assets/logo-placeholder.svg";
  image.alt = item.title || "";
  document.getElementById("galleryModalCategory").textContent = getCategoryLabel(item.category);
  document.getElementById("galleryModalDate").textContent = item.date || "";
  document.getElementById("galleryModalLocation").textContent = item.location || "সাতক্ষীরা";
  document.getElementById("galleryModalTitle").textContent = item.title || "";
  document.getElementById("galleryModalDescription").textContent = item.description || "";

  const sourceBtn = document.getElementById("modalSourceBtn");
  const sourceUrl = getGallerySourceUrl(item);
  sourceBtn.href = sourceUrl;
  sourceBtn.classList.toggle("hidden", !sourceUrl);

  modal.classList.remove("hidden");
  document.body.classList.add("modal-open");
}

function getSafeExternalUrl(rawUrl) {
  const cleanUrl = String(rawUrl || "").trim();
  if (!cleanUrl) return "";
  try {
    const parsed = new URL(cleanUrl, window.location.href);
    return parsed.protocol === "http:" || parsed.protocol === "https:" ? parsed.href : "";
  } catch (err) {
    return "";
  }
}

function renderTeam(members) {
  const grid = document.getElementById("teamGrid");
  if (!grid) return;

  grid.innerHTML = members
    .map(
      (m, index) => `
      <article class="team-card" data-member-index="${index}" tabindex="0" role="button" aria-label="${escapeHtml(m.name)} এর বায়োডাটা দেখুন">
        <img
          src="${escapeHtml(m.photo_url || "assets/logo-placeholder.svg")}"
          onerror="this.onerror=null; this.src='assets/logo-placeholder.svg';"
          alt="${escapeHtml(m.name)}"
          class="team-avatar"
          loading="lazy"
        />
        <h3>${escapeHtml(m.name)}</h3>
        <span class="team-role">${escapeHtml(m.role)}</span>
        <div class="team-area">${escapeHtml(m.upazila || "সাতক্ষীরা")}</div>
        <span class="team-bio-link">বায়োডাটা দেখুন <span aria-hidden="true">→</span></span>
      </article>
    `
    )
    .join("");

  grid.querySelectorAll(".team-card").forEach((card, idx) => {
    card.addEventListener("click", () => openTeamBioModal(members[idx]));
    card.addEventListener("keydown", (event) => {
      if ((event.key === "Enter" || event.key === " ") && event.target === card) {
        event.preventDefault();
        openTeamBioModal(members[idx]);
      }
    });
  });
}

function openTeamBioModal(member) {
  const modal = document.getElementById("teamBioModal");
  if (!modal || !member) return;

  const avatar = document.getElementById("teamBioAvatar");
  avatar.src = member.photo_url || "assets/logo-placeholder.svg";
  avatar.onerror = function () {
    this.onerror = null;
    this.src = "assets/logo-placeholder.svg";
  };
  avatar.alt = member.name || "";

  document.getElementById("teamBioName").textContent = member.name || "";
  document.getElementById("teamBioRole").textContent = member.role || "স্বেচ্ছাসেবী সদস্য";
  document.getElementById("teamBioUpazila").textContent = member.upazila || "সাতক্ষীরা";

  const defaultBio = `${member.name || "এই সদস্য"} সাতক্ষীরা সাইবার ক্রাইম এ্যালার্ট টিমের (${member.upazila || "সাতক্ষীরা"}) একজন নিবেদিতপ্রাণ ${member.role || "স্বেচ্ছাসেবী"} হিসেবে সাইবার সচেতনতা ও ভুক্তভোগীদের সহায়তায় কাজ করছেন।`;
  document.getElementById("teamBioText").textContent =
    String(member.bio || "").trim() || defaultBio;

  const fbBtn = document.getElementById("teamBioFbBtn");
  const fbUrl = getSafeExternalUrl(member.facebook_url || member.social_url || member.link);
  fbBtn.href = fbUrl;
  fbBtn.classList.toggle("hidden", !fbUrl);

  modal.classList.remove("hidden");
  document.body.classList.add("modal-open");
}

function renderGuides(items) {
  const container = document.getElementById("guideDocuments");
  if (!container) return;

  const sourceGuides = (Array.isArray(items) && items.length
    ? items
    : window.SiteData.getDefaultGuides()).map((item) => ({
      ...item,
      cover_url: item.cover_url || "assets/og-preview.jpg"
    }));
  const setSize = Math.max(8, sourceGuides.length);
  const guides = Array.from(
    { length: setSize },
    (_, index) => sourceGuides[index % sourceGuides.length]
  );

  const renderGroup = (guideSet, isDuplicate) => `
    <div class="guides-marquee-group" ${isDuplicate ? 'aria-hidden="true"' : ""}>
      ${guideSet.map((item, index) => `
        <article class="guide-file-card" data-guide-index="${index}" tabindex="${isDuplicate ? "-1" : "0"}" role="button"
          aria-label="${escapeHtml(item.title || "নথি পড়ুন")}">
          <div class="guide-file-cover">
            <img src="${escapeHtml(item.cover_url)}" alt="" loading="lazy"
              onerror="this.onerror=null; this.src='assets/og-preview.jpg';" />
            <span class="guide-file-topic">${escapeHtml(item.topic || "সচেতনতামূলক নির্দেশিকা")}</span>
          </div>
          <div class="guide-file-details">
            <time class="guide-file-date">${escapeHtml(item.date || "")}</time>
            <span class="guide-file-title">${escapeHtml(item.title || "")}</span>
            <span class="guide-file-action">ফাইলটি খুলুন ও পড়ুন <span aria-hidden="true">→</span></span>
          </div>
        </article>
      `).join("")}
    </div>
  `;

  container.innerHTML = `
    <div class="guides-marquee-wrapper">
      <div class="guides-marquee-track">
        ${renderGroup(guides, false)}
        ${renderGroup(guides, true)}
      </div>
    </div>
  `;

  container.querySelectorAll(".guide-file-card").forEach((card) => {
    const guide = guides[Number(card.dataset.guideIndex)];
    card.addEventListener("click", () => openGuideReader(guide));
    card.addEventListener("keydown", (event) => {
      if ((event.key === "Enter" || event.key === " ") && event.target === card) {
        event.preventDefault();
        openGuideReader(guide);
      }
    });
  });
}

function openGuideReader(item) {
  const modal = document.getElementById("guideReaderModal");
  if (!modal || !item) return;

  document.getElementById("guideReaderTopic").textContent = item.topic || "সচেতনতামূলক নির্দেশিকা";
  const date = document.getElementById("guideReaderDate");
  date.textContent = item.date || "";
  date.dateTime = item.date || "";
  document.getElementById("guideReaderTitle").textContent = item.title || "";

  const content = document.getElementById("guideReaderContent");
  const paragraphs = String(item.content || "").split(/\n+/).map((text) => text.trim()).filter(Boolean);
  content.innerHTML = paragraphs.length
    ? paragraphs.map((text) => `<p>${escapeHtml(text)}</p>`).join("")
    : "<p>এই নথির বিস্তারিত লেখা পাওয়া যায়নি।</p>";

  const copyBtn = document.getElementById("guideCopyBtn");
  const copyStatus = document.getElementById("guideCopyStatus");
  copyStatus.textContent = "";
  copyBtn.onclick = async () => {
    const message = [item.topic, item.date, item.title, item.content]
      .filter(Boolean)
      .join("\n\n");
    if (!navigator.clipboard || !navigator.clipboard.writeText) {
      copyStatus.textContent = "এই ব্রাউজারে লেখা কপি করার সুবিধা পাওয়া যাচ্ছে না।";
      return;
    }
    try {
      await navigator.clipboard.writeText(message);
      copyStatus.textContent = "বার্তা কপি হয়েছে।";
    } catch (error) {
      console.error("Could not copy guide text:", error);
      copyStatus.textContent = "বার্তা কপি করা যায়নি। আবার চেষ্টা করুন।";
    }
  };

  modal.classList.remove("hidden");
  document.body.classList.add("modal-open");
}

function setupReportForm(settings) {
  const form = document.getElementById("cyberReportForm");
  const ticketBox = document.getElementById("ticketBox");
  const ticketIdSpan = document.getElementById("generatedTicketId");
  const sendWaBtn = document.getElementById("sendWhatsappBtn");
  const sendMsgBtn = document.getElementById("sendMessengerBtn");
  const copyTicketBtn = document.getElementById("copyTicketBtn");
  const submitBtn = document.getElementById("submitReportBtn");
  const submitStatus = document.getElementById("reportSubmitStatus");

  let lastSummaryText = "";

  if (!form) return;

  form.addEventListener("submit", async (e) => {
    e.preventDefault();

    const name = document.getElementById("victimName").value.trim() || "নাম প্রকাশে অনিচ্ছুক";
    const phone = document.getElementById("victimPhone").value.trim();
    const upazila = document.getElementById("victimUpazila").value;
    const category = document.getElementById("issueCategory").value;
    const suspect = document.getElementById("suspectLink").value.trim() || "দেওয়া হয়নি";
    const details = document.getElementById("issueDetails").value.trim();

    const randomCode = Math.floor(1000 + Math.random() * 9000);
    const ticketId = `SCCAT-2026-${randomCode}`;

    lastSummaryText =
      `*সাতক্ষীরা সাইবার ক্রাইম এ্যালার্ট টিম — অভিযোগ রিপোর্ট*
` +
      `ট্র্যাকিং আইডি: ${ticketId}
` +
      `নাম: ${name}
` +
      `যোগাযোগ: ${phone}
` +
      `উপজেলা: ${upazila}
` +
      `সমস্যার ধরন: ${category}
` +
      `অভিযুক্ত লিংক/নম্বর: ${suspect}
` +
      `বিবরণ: ${details}`;

    const reportUrl = window.SITE_CONFIG.REPORT_SUBMISSION_URL || window.SITE_CONFIG.DATA_SOURCE_URL;
    let submitStatusText = "রিপোর্ট পাঠানোর ঠিকানা সেট করা নেই।";

    if (reportUrl) {
      if (submitBtn) {
        submitBtn.disabled = true;
        submitBtn.textContent = "রিপোর্ট পাঠানো হচ্ছে...";
      }

      try {
        await fetch(reportUrl, {
          method: "POST",
          mode: "no-cors",
          headers: { "Content-Type": "text/plain;charset=utf-8" },
          body: JSON.stringify({
            ticketId,
            name,
            phone,
            upazila,
            category,
            suspect,
            details
          })
        });
        submitStatusText = "পাঠানোর অনুরোধ করা হয়েছে; সংরক্ষণ নিশ্চিত করা যায়নি।";
      } catch (err) {
        console.error("Report submission failed:", err);
        submitStatusText = "রিপোর্ট পাঠানো যায়নি। তথ্য কপি করে WhatsApp বা Messenger-এ পাঠান।";
      } finally {
        if (submitBtn) {
          submitBtn.disabled = false;
          submitBtn.textContent = "অভিযোগ জমা দিন ও ট্র্যাকিং আইডি তৈরি করুন";
        }
      }
    }

    ticketIdSpan.textContent = ticketId;
    if (submitStatus) submitStatus.textContent = submitStatusText;
    ticketBox.classList.remove("hidden");
    ticketBox.scrollIntoView({ behavior: "smooth", block: "nearest" });
  });

  if (sendWaBtn) {
    sendWaBtn.addEventListener("click", () => {
      const waNumber = (settings.whatsapp_number || "8801700000000").replace(/\D/g, "");
      const waUrl = `https://wa.me/${waNumber}?text=${encodeURIComponent(lastSummaryText)}`;
      window.open(waUrl, "_blank", "noopener");
    });
  }

  if (sendMsgBtn) {
    sendMsgBtn.addEventListener("click", () => {
      const username = (settings.messenger_username || "sccatsatkhira").replace(/^@/, "");
      const messengerUrl = `https://m.me/${encodeURIComponent(username)}`;
      window.open(messengerUrl, "_blank", "noopener");

      if (!navigator.clipboard || !navigator.clipboard.writeText) {
        if (submitStatus) submitStatus.textContent = "স্বয়ংক্রিয়ভাবে তথ্য কপি করা যায়নি। “তথ্য কপি করুন” বাটন ব্যবহার করুন।";
        return;
      }
      navigator.clipboard.writeText(lastSummaryText).then(() => {
        if (submitStatus) submitStatus.textContent = "রিপোর্টের তথ্য কপি হয়েছে; Messenger-এ পেস্ট করে পাঠান।";
      }).catch((err) => {
        console.error("Could not copy report for Messenger:", err);
        if (submitStatus) submitStatus.textContent = "তথ্য কপি করা যায়নি। নিচের “তথ্য কপি করুন” বাটন ব্যবহার করুন।";
      });
    });
  }

  if (copyTicketBtn) {
    copyTicketBtn.addEventListener("click", () => {
      if (!navigator.clipboard || !navigator.clipboard.writeText) {
        if (submitStatus) submitStatus.textContent = "এই ব্রাউজারে clipboard ব্যবহার করা যাচ্ছে না।";
        return;
      }
      navigator.clipboard.writeText(lastSummaryText).then(() => {
        copyTicketBtn.textContent = "কপি সম্পন্ন হয়েছে!";
        setTimeout(() => {
          copyTicketBtn.textContent = "তথ্য কপি করুন";
        }, 2000);
      }).catch((err) => {
        console.error("Could not copy report:", err);
        if (submitStatus) submitStatus.textContent = "তথ্য কপি করা যায়নি। ব্রাউজার clipboard permission পরীক্ষা করুন।";
      });
    });
  }
}

function escapeHtml(str) {
  if (!str) return "";
  return String(str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#039;");
}

function animateHeroStats() {
  const statItems = document.querySelectorAll("#heroStats .stat-item");
  if (!statItems.length) return;

  const revealAll = () => {
    statItems.forEach((item) => item.classList.add("is-visible"));
  };
  const prefersReducedMotion =
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches;

  if (
    prefersReducedMotion ||
    typeof window.IntersectionObserver !== "function" ||
    typeof window.requestAnimationFrame !== "function"
  ) {
    revealAll();
    return;
  }

  const bnDigits = ["০", "১", "২", "৩", "৪", "৫", "৬", "৭", "৮", "৯"];
  const toBn = (num) => String(num).replace(/\d/g, (d) => bnDigits[d]);
  const toEn = (str) =>
    String(str).replace(/[০-৯]/g, (d) => bnDigits.indexOf(d));

  function runCounter(strongEl) {
    const rawText = strongEl.textContent.trim();
    const match = rawText.match(/^([^\d০-৯]*)([\d০-৯]+)(.*)$/);
    if (!match) return;

    const prefix = match[1];
    const numStr = match[2];
    const suffix = match[3];
    const isBangla = /[০-৯]/.test(numStr);
    const target = parseInt(toEn(numStr), 10);
    if (Number.isNaN(target)) return;

    const duration = 1600;
    const startTime = performance.now();

    function step(now) {
      const progress = Math.min((now - startTime) / duration, 1);
      const eased = progress === 1 ? 1 : 1 - Math.pow(2, -10 * progress);
      const current = Math.round(eased * target);
      const formatted = isBangla ? toBn(current) : String(current);
      strongEl.textContent = `${prefix}${formatted}${suffix}`;

      if (progress < 1) {
        window.requestAnimationFrame(step);
      }
    }

    window.requestAnimationFrame(step);
  }

  const observer = new window.IntersectionObserver(
    (entries, obs) => {
      entries.forEach((entry) => {
        if (entry.isIntersecting) {
          entry.target.classList.add("is-visible");
          const strongEl = entry.target.querySelector("strong");
          if (strongEl) runCounter(strongEl);
          obs.unobserve(entry.target);
        }
      });
    },
    { threshold: 0.25 }
  );

  statItems.forEach((item) => observer.observe(item));
}
