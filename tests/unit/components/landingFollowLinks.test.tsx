/**
 * Marketing footer follow links (LinkedIn, X) and the Organization JSON-LD sameAs they mirror.
 */
import { describe, it, expect, afterEach } from 'vitest';
import { render, screen, cleanup } from '@testing-library/react';
import { LandingFooter } from '@/components/landing/LandingPricingTestimonialsFooter';
import { buildGraph } from '@/components/seo/LandingJsonLd';

const LINKEDIN = 'https://www.linkedin.com/company/isaflow';
const X = 'https://x.com/ISAFlowZA';

afterEach(cleanup);

describe('landing footer follow links', () => {
  it.each([
    ['LinkedIn', LINKEDIN, 'ISAFlow on LinkedIn (opens in a new tab)'],
    ['X', X, 'ISAFlow on X (opens in a new tab)'],
  ])('renders the %s link', (text, href, label) => {
    render(<LandingFooter />);
    const link = screen.getByRole('link', { name: label });
    expect(link).toHaveTextContent(text);
    expect(link).toHaveAttribute('href', href);
    expect(link).toHaveAttribute('target', '_blank');
    expect(link.getAttribute('rel')?.split(/\s+/)).toContain('noopener');
  });
});

describe('landing JSON-LD Organization', () => {
  it('lists exactly the LinkedIn and X profiles in sameAs', () => {
    const org = buildGraph()['@graph'].find((n) => n['@type'] === 'Organization');
    expect(org?.sameAs).toEqual([LINKEDIN, X]);
  });
});
