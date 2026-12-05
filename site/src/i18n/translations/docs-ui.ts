/**
 * Chrome strings of the docs navigation (menu, breadcrumb, prev/next, table of contents, the
 * "not translated yet" notice). Section headings and the guides labels stay in `common.ts`.
 *
 * `quc` and `mix` have no entry: `getTranslation` falls back to English for them, the same as
 * `common.ts` does for every locale it does not carry.
 */
export interface DocsUi {
  docsMenu: string;
  onThisPage: string;
  breadcrumb: string;
  previous: string;
  next: string;
  /** Shown above an article that is displayed in English because the locale has no page of its own. */
  untranslatedNotice: string;
  /** The sidebar marker's accessible name. */
  untranslatedMarker: string;
}

export const docsUi: Record<string, DocsUi> = {
  en: {
    docsMenu: 'Docs menu',
    onThisPage: 'On this page',
    breadcrumb: 'Breadcrumb',
    previous: 'Previous',
    next: 'Next',
    untranslatedNotice: "This page isn't available in your language yet. Showing the English version.",
    untranslatedMarker: 'Not translated yet — shown in English',
  },
  es: {
    docsMenu: 'Menú de documentación',
    onThisPage: 'En esta página',
    breadcrumb: 'Ruta de navegación',
    previous: 'Anterior',
    next: 'Siguiente',
    untranslatedNotice: 'Esta página aún no está disponible en tu idioma. Se muestra la versión en inglés.',
    untranslatedMarker: 'Sin traducir — se muestra en inglés',
  },
  zh: {
    docsMenu: '文档菜单',
    onThisPage: '本页内容',
    breadcrumb: '导航路径',
    previous: '上一页',
    next: '下一页',
    untranslatedNotice: '此页面暂无您所用语言的版本，现显示英文版。',
    untranslatedMarker: '尚未翻译 — 以英文显示',
  },
  tl: {
    docsMenu: 'Menu ng dokumentasyon',
    onThisPage: 'Sa pahinang ito',
    breadcrumb: 'Landas ng nabigasyon',
    previous: 'Nakaraan',
    next: 'Susunod',
    untranslatedNotice: 'Hindi pa available ang pahinang ito sa iyong wika. Ipinapakita ang bersyong Ingles.',
    untranslatedMarker: 'Hindi pa naisasalin — ipinapakita sa Ingles',
  },
  vi: {
    docsMenu: 'Menu tài liệu',
    onThisPage: 'Trong trang này',
    breadcrumb: 'Đường dẫn điều hướng',
    previous: 'Trước',
    next: 'Tiếp theo',
    untranslatedNotice: 'Trang này chưa có bản dịch sang ngôn ngữ của bạn. Đang hiển thị bản tiếng Anh.',
    untranslatedMarker: 'Chưa dịch — hiển thị bằng tiếng Anh',
  },
  ar: {
    docsMenu: 'قائمة التوثيق',
    onThisPage: 'في هذه الصفحة',
    breadcrumb: 'مسار التنقل',
    previous: 'السابق',
    next: 'التالي',
    untranslatedNotice: 'هذه الصفحة غير متاحة بلغتك بعد. يتم عرض النسخة الإنجليزية.',
    untranslatedMarker: 'غير مترجمة بعد — معروضة بالإنجليزية',
  },
  fr: {
    docsMenu: 'Menu de la documentation',
    onThisPage: 'Sur cette page',
    breadcrumb: 'Fil d’Ariane',
    previous: 'Précédent',
    next: 'Suivant',
    untranslatedNotice: 'Cette page n’est pas encore disponible dans votre langue. La version anglaise est affichée.',
    untranslatedMarker: 'Pas encore traduite — affichée en anglais',
  },
  ht: {
    docsMenu: 'Meni dokimantasyon',
    onThisPage: 'Nan paj sa a',
    breadcrumb: 'Chemen navigasyon',
    previous: 'Anvan',
    next: 'Swivan',
    untranslatedNotice: 'Paj sa a poko disponib nan lang ou. N ap montre vèsyon anglè a.',
    untranslatedMarker: 'Poko tradui — montre an anglè',
  },
  ko: {
    docsMenu: '문서 메뉴',
    onThisPage: '이 페이지에서',
    breadcrumb: '이동 경로',
    previous: '이전',
    next: '다음',
    untranslatedNotice: '이 페이지는 아직 사용자의 언어로 제공되지 않습니다. 영어 버전을 표시합니다.',
    untranslatedMarker: '아직 번역되지 않음 — 영어로 표시',
  },
  ru: {
    docsMenu: 'Меню документации',
    onThisPage: 'На этой странице',
    breadcrumb: 'Навигационная цепочка',
    previous: 'Назад',
    next: 'Далее',
    untranslatedNotice: 'Эта страница ещё не переведена на ваш язык. Показана английская версия.',
    untranslatedMarker: 'Не переведено — показано на английском',
  },
  hi: {
    docsMenu: 'दस्तावेज़ मेनू',
    onThisPage: 'इस पृष्ठ पर',
    breadcrumb: 'नेविगेशन पथ',
    previous: 'पिछला',
    next: 'अगला',
    untranslatedNotice: 'यह पृष्ठ अभी आपकी भाषा में उपलब्ध नहीं है। अंग्रेज़ी संस्करण दिखाया जा रहा है।',
    untranslatedMarker: 'अभी अनूदित नहीं — अंग्रेज़ी में दिखाया गया',
  },
  pt: {
    docsMenu: 'Menu da documentação',
    onThisPage: 'Nesta página',
    breadcrumb: 'Trilha de navegação',
    previous: 'Anterior',
    next: 'Próxima',
    untranslatedNotice: 'Esta página ainda não está disponível no seu idioma. Mostrando a versão em inglês.',
    untranslatedMarker: 'Ainda não traduzida — exibida em inglês',
  },
  de: {
    docsMenu: 'Dokumentationsmenü',
    onThisPage: 'Auf dieser Seite',
    breadcrumb: 'Brotkrumennavigation',
    previous: 'Zurück',
    next: 'Weiter',
    untranslatedNotice: 'Diese Seite ist noch nicht in Ihrer Sprache verfügbar. Die englische Version wird angezeigt.',
    untranslatedMarker: 'Noch nicht übersetzt — auf Englisch angezeigt',
  },
  uk: {
    docsMenu: 'Меню документації',
    onThisPage: 'На цій сторінці',
    breadcrumb: 'Навігаційний ланцюжок',
    previous: 'Назад',
    next: 'Далі',
    untranslatedNotice: 'Цієї сторінки ще немає вашою мовою. Показано англійську версію.',
    untranslatedMarker: 'Ще не перекладено — показано англійською',
  },
  fa: {
    docsMenu: 'منوی مستندات',
    onThisPage: 'در این صفحه',
    breadcrumb: 'مسیر ناوبری',
    previous: 'قبلی',
    next: 'بعدی',
    untranslatedNotice: 'این صفحه هنوز به زبان شما در دسترس نیست. نسخهٔ انگلیسی نمایش داده می‌شود.',
    untranslatedMarker: 'هنوز ترجمه نشده — به انگلیسی نمایش داده می‌شود',
  },
  tr: {
    docsMenu: 'Belge menüsü',
    onThisPage: 'Bu sayfada',
    breadcrumb: 'Gezinti yolu',
    previous: 'Önceki',
    next: 'Sonraki',
    untranslatedNotice: 'Bu sayfa henüz dilinizde mevcut değil. İngilizce sürüm gösteriliyor.',
    untranslatedMarker: 'Henüz çevrilmedi — İngilizce gösteriliyor',
  },
  ku: {
    docsMenu: 'Menûya belgekirinê',
    onThisPage: 'Di vê rûpelê de',
    breadcrumb: 'Rêya navîgasyonê',
    previous: 'Ya berê',
    next: 'Ya din',
    untranslatedNotice: 'Ev rûpel hê bi zimanê te nayê peydakirin. Guhertoya îngilîzî tê nîşandan.',
    untranslatedMarker: 'Hê nehatiye wergerandin — bi îngilîzî tê nîşandan',
  },
  so: {
    docsMenu: 'Liiska dukumentiyada',
    onThisPage: 'Boggan dhexdiisa',
    breadcrumb: 'Wadada hagidda',
    previous: 'Hore',
    next: 'Xiga',
    untranslatedNotice: 'Boggan weli looma heli karo luuqaddaada. Waxaa la tusayaa nooca Ingiriisiga.',
    untranslatedMarker: 'Weli lama turjumin — waxaa lagu tusay Ingiriisi',
  },
  am: {
    docsMenu: 'የሰነድ ምናሌ',
    onThisPage: 'በዚህ ገጽ ላይ',
    breadcrumb: 'የአሰሳ መንገድ',
    previous: 'ቀዳሚ',
    next: 'ቀጣይ',
    untranslatedNotice: 'ይህ ገጽ እስካሁን በቋንቋዎ አይገኝም። የእንግሊዝኛው ስሪት እየታየ ነው።',
    untranslatedMarker: 'ገና አልተተረጎመም — በእንግሊዝኛ ታይቷል',
  },
  my: {
    docsMenu: 'စာတမ်းမီနူး',
    onThisPage: 'ဤစာမျက်နှာတွင်',
    breadcrumb: 'လမ်းကြောင်း',
    previous: 'ယခင်',
    next: 'နောက်',
    untranslatedNotice: 'ဤစာမျက်နှာကို သင့်ဘာသာစကားဖြင့် မရရှိသေးပါ။ အင်္ဂလိပ်ဗားရှင်းကို ပြထားပါသည်။',
    untranslatedMarker: 'မဘာသာပြန်ရသေးပါ — အင်္ဂလိပ်ဖြင့် ပြထားသည်',
  },
};
