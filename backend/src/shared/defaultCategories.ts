export interface DefaultCategorySeed {
  slug: string;
  name: string;
  nameAr: string;
  description: string;
  color: string;
  icon: string;
  isDefault: true;
}

/**
 * Exact 11 default bilingual (EN/AR) SubVault categories matching `src/data/seedData.ts`.
 * Automatically seeded into every newly created Personal or Company workspace.
 */
export const DEFAULT_WORKSPACE_CATEGORIES: readonly DefaultCategorySeed[] = [
  {
    slug: 'cat_domains',
    name: 'Domains',
    nameAr: 'النطاقات',
    description: 'Domain name registrations, DNS zones, and registrar renewals.',
    color: '#0057FF',
    icon: 'Globe',
    isDefault: true,
  },
  {
    slug: 'cat_hosting_vps',
    name: 'Hosting & VPS',
    nameAr: 'الاستضافة والخوادم الافتراضية',
    description: 'Virtual private servers, web hosting plans, and managed instances.',
    color: '#0EA5E9',
    icon: 'Server',
    isDefault: true,
  },
  {
    slug: 'cat_dedicated',
    name: 'Dedicated Servers',
    nameAr: 'الخوادم المخصصة',
    description: 'Bare-metal infrastructure and dedicated colocation hardware.',
    color: '#6366F1',
    icon: 'HardDrive',
    isDefault: true,
  },
  {
    slug: 'cat_cloud',
    name: 'Cloud Services',
    nameAr: 'الخدمات السحابية',
    description: 'IaaS, Kubernetes clusters, object storage, and CDN networks.',
    color: '#3B82F6',
    icon: 'Cloud',
    isDefault: true,
  },
  {
    slug: 'cat_ssl',
    name: 'SSL Certificates',
    nameAr: 'شهادات SSL',
    description: 'Wildcard, EV, and organization-validated TLS certificates.',
    color: '#10B981',
    icon: 'ShieldCheck',
    isDefault: true,
  },
  {
    slug: 'cat_software',
    name: 'Software & Licenses',
    nameAr: 'البرمجيات والتراخيص',
    description: 'IDE seats, enterprise software licenses, and developer utilities.',
    color: '#8B5CF6',
    icon: 'KeyRound',
    isDefault: true,
  },
  {
    slug: 'cat_ai',
    name: 'AI Tools',
    nameAr: 'أدوات الذكاء الاصطناعي',
    description: 'LLM workspaces, API platforms, and generative AI subscriptions.',
    color: '#06B6D4',
    icon: 'Cpu',
    isDefault: true,
  },
  {
    slug: 'cat_design',
    name: 'Design & Creative Tools',
    nameAr: 'أدوات التصميم والإبداع',
    description: 'Creative suites, prototyping software, and digital asset libraries.',
    color: '#EC4899',
    icon: 'Palette',
    isDefault: true,
  },
  {
    slug: 'cat_productivity',
    name: 'Productivity',
    nameAr: 'الإنتاجية والعمل',
    description: 'Email suites, office collaboration, project management, and docs.',
    color: '#F59E0B',
    icon: 'Briefcase',
    isDefault: true,
  },
  {
    slug: 'cat_security',
    name: 'Security',
    nameAr: 'الأمن السيبراني',
    description: 'Password vaults, WAF, SIEM monitoring, and endpoint protection.',
    color: '#EF4444',
    icon: 'Lock',
    isDefault: true,
  },
  {
    slug: 'cat_other',
    name: 'Other',
    nameAr: 'أخرى',
    description: 'Miscellaneous recurring operational and administrative services.',
    color: '#64748B',
    icon: 'Layers',
    isDefault: true,
  },
];
