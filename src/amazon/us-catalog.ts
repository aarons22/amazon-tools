import type { Page } from 'playwright';
import { ReadError } from '../profile.ts';
import { asinPattern } from './us-order-history.ts';
import { usdMinor } from './us-money.ts';

export const searchPageLimit = 20;
const catalogReadsPerWindow = 20;
const catalogWindowMs = 10 * 60_000;
const catalogReads = new Map<string, number[]>();

// Search and product pages are what Amazon guards most closely, so keep each account to a
// human pace and report the limit instead of retrying.
export function takeCatalogRead(alias: string, now = Date.now()) {
  const recent = (catalogReads.get(alias) ?? []).filter(time => time > now - catalogWindowMs);
  if (recent.length >= catalogReadsPerWindow) throw new ReadError('rate_limited');
  recent.push(now);
  catalogReads.set(alias, recent);
}

// An ASIN, or an amazon.com product link such as /dp/<ASIN>, /<title>/dp/<ASIN> or /gp/product/<ASIN>.
export function productAsinFrom(value: string) {
  const trimmed = value.trim();
  if (asinPattern.test(trimmed.toUpperCase())) return trimmed.toUpperCase();
  const url = URL.parse(trimmed);
  if (!url || url.protocol !== 'https:' || !/^(www\.|smile\.)?amazon\.com$/.test(url.hostname)) {
    throw new ReadError('invalid_product');
  }
  const asin = /\/(?:dp|gp\/product|gp\/aw\/d)\/([A-Za-z0-9]{10})(?:\/|$)/.exec(url.pathname)?.[1]?.toUpperCase();
  if (!asin || !asinPattern.test(asin)) throw new ReadError('invalid_product');
  return asin;
}

const clean = (value: string | null | undefined) => value?.replace(/\s+/g, ' ').trim() || null;

const imageHosts = new Set(['m.media-amazon.com', 'images-na.ssl-images-amazon.com']);

// Full-size URL for an Amazon product image. Size modifiers such as "._AC_UY218_" and Amazon's
// "/images/W/<experiment>" prefix are removed, so .../images/W/X/images/I/71abc._AC_UY218_.jpg
// becomes https://m.media-amazon.com/images/I/71abc.jpg.
export function productImageUrl(value: string | null | undefined) {
  const url = value ? URL.parse(value.trim()) : null;
  if (!url || url.protocol !== 'https:' || !imageHosts.has(url.hostname)) return null;
  const match = /^(?:\/images\/W\/[^/]+)?\/images\/I\/([A-Za-z0-9+%-]+)(?:\.[^/]*)?\.(jpg|jpeg|png|gif|webp)$/i.exec(url.pathname);
  return match ? `https://${url.hostname}/images/I/${match[1]}.${match[2].toLowerCase()}` : null;
}

function money(value: string | null) {
  if (!value) return null;
  try {
    return usdMinor(value);
  } catch {
    return null;
  }
}

function rating(value: string | null) {
  const match = /^(\d(?:\.\d)?) out of 5 stars/.exec(value ?? '');
  return match ? Number(match[1]) : null;
}

function count(value: string | null) {
  const match = /([\d,]+)/.exec(value ?? '');
  return match ? Number(match[1].replaceAll(',', '')) : null;
}

// Read one search results page. Sponsored cards are dropped and counted, never returned.
export async function parseUsSearch(page: Page) {
  const raw = await page.evaluate(() => {
    // Text without inline <script> or <style> content, which Amazon nests in some blocks.
    const text = (element: Element | null | undefined) => {
      if (!element) return null;
      const copy = element.cloneNode(true) as Element;
      copy.querySelectorAll('script, style, template').forEach(node => node.remove());
      return copy.textContent?.replace(/\s+/g, ' ').trim() || null;
    };
    const cards = Array.from(document.querySelectorAll('[data-component-type="s-search-result"]'));
    return {
      cards: cards.map(card => {
        // Some cards put the brand in its own heading before the product title.
        const headings = Array.from(card.querySelectorAll('[data-cy="title-recipe"] h2'));
        const heading = headings.find(node => node.hasAttribute('aria-label')) ?? headings.find(node => node.closest('a')) ??
          headings.at(-1) ?? card.querySelector('h2');
        const brand = headings.find(node => node !== heading && !node.closest('a'));
        const reviews = card.querySelector('[data-cy="reviews-block"]');
        const price = card.querySelector('[data-cy="price-recipe"]') ?? card;
        const delivery = card.querySelector('[data-cy="delivery-block"]');
        return {
          asin: card.getAttribute('data-asin'),
          sponsored: card.classList.contains('AdHolder') ||
            !!card.querySelector('.puis-sponsored-label-text, .s-sponsored-label-text, [data-component-type="sp-sponsored-result"], a[href*="/sspa/click"]') ||
            Array.from(card.querySelectorAll('h2')).some(node => /^Sponsored\b/i.test(node.getAttribute('aria-label') ?? '')),
          title: text(heading),
          brand: text(brand),
          price: text(price.querySelector('.a-price:not(.a-text-price) .a-offscreen')),
          listPrice: text(price.querySelector('.a-price.a-text-price .a-offscreen')),
          rating: text(reviews?.querySelector('.a-icon-alt')),
          ratingCount: reviews?.querySelector('a[aria-label$=" ratings"], a[aria-label$=" rating"]')?.getAttribute('aria-label') ?? null,
          bought: Array.from(reviews?.querySelectorAll('span') ?? []).map(text).find(value => /bought in past/.test(value ?? '')) ?? null,
          badge: text(card.querySelector('.a-badge-text')),
          image: (() => {
            const image = card.querySelector('img.s-image');
            const largest = image?.getAttribute('srcset')?.split(',').map(entry => entry.trim().split(/\s+/)[0]).at(-1);
            return largest || image?.getAttribute('src') || null;
          })(),
          prime: !!delivery?.querySelector('.a-icon-prime'),
          delivery: delivery
            ? Array.from(delivery.querySelectorAll('[class*="-delivery-message"]')).map(text)
            : [text(card.querySelector('[data-cy="delivery-recipe"]'))],
        };
      }),
      nextHref: document.querySelector('a.s-pagination-next')?.getAttribute('href') ?? null,
    };
  });
  const seen = new Set<string>();
  let sponsored = 0;
  const results = [];
  for (const card of raw.cards) {
    if (!card.asin || !asinPattern.test(card.asin)) continue;
    if (card.sponsored) {
      sponsored++;
      continue;
    }
    if (seen.has(card.asin) || !card.title) continue;
    seen.add(card.asin);
    results.push({
      asin: card.asin,
      title: card.title,
      brand: clean(card.brand),
      url: 'https://www.amazon.com/dp/' + card.asin,
      imageUrl: productImageUrl(card.image),
      priceMinor: money(card.price),
      listPriceMinor: money(card.listPrice),
      currency: 'USD',
      prime: card.prime,
      rating: rating(card.rating),
      ratingCount: count(card.ratingCount),
      boughtPastMonth: clean(card.bought),
      badge: clean(card.badge),
      delivery: card.delivery.map(clean).filter((line): line is string => !!line && !/^Deliver to\b/.test(line)),
    });
  }
  return { results, sponsoredExcluded: sponsored, hasNextPage: raw.nextHref !== null};
}

// Read one product page: title, rating and each buying option in the buy box. The delivery
// location ("Deliver to <name> - <city> <ZIP>") is never read.
export async function parseUsProduct(page: Page, asin: string) {
  const raw = await page.evaluate(() => {
    // Text without inline <script> or <style> content, which Amazon nests in some blocks.
    const text = (element: Element | null | undefined) => {
      if (!element) return null;
      const copy = element.cloneNode(true) as Element;
      copy.querySelectorAll('script, style, template').forEach(node => node.remove());
      return copy.textContent?.replace(/\s+/g, ' ').trim() || null;
    };
    const after = (root: Element, label: string) => {
      const node = Array.from(root.querySelectorAll('span, div')).find(element =>
        element.children.length === 0 && text(element) === label);
      return text(node?.nextElementSibling);
    };
    const buybox = document.querySelector('#buybox') ?? document.querySelector('#rightCol');
    const rows = buybox ? Array.from(buybox.querySelectorAll('[data-buying-option-index]')) : [];
    const offers = (rows.length ? rows : buybox ? [buybox] : []).map(row => ({
      label: text(row.querySelector('.accordion-caption')),
      price: text(row.querySelector('#corePrice_feature_div .a-price:not(.a-text-price) .a-offscreen, #corePriceDisplay_desktop_feature_div .a-price:not(.a-text-price) .a-offscreen')),
      listPrice: text(row.querySelector('#corePriceDisplay_desktop_feature_div .a-price.a-text-price .a-offscreen, #corePrice_feature_div .a-price.a-text-price .a-offscreen')),
      prime: !!row.querySelector('#primeBadgeAndShippingMessageAbbreviated_feature_div .a-icon-prime, i.a-icon-prime'),
      delivery: Array.from(row.querySelectorAll('[data-csa-c-delivery-time]')).map(node => ({
        time: node.getAttribute('data-csa-c-delivery-time'),
        price: node.getAttribute('data-csa-c-delivery-price'),
        condition: node.getAttribute('data-csa-c-delivery-condition'),
        cutoff: node.getAttribute('data-csa-c-delivery-cutoff'),
        program: node.getAttribute('data-csa-c-delivery-benefit-program-id'),
      })),
      availability: text(row.querySelector('#availability .primary-availability-message, #availability')),
      shipsFrom: after(row, 'Ships from:'),
      soldBy: after(row, 'Sold by:'),
    }));
    // The gallery is data in an inline script. With JavaScript off it is only read as text, never run.
    const gallerySource = Array.from(document.querySelectorAll('script'), script => script.textContent ?? '')
      .map(source => source.indexOf("'colorImages'") < 0 ? null : source.slice(source.indexOf("'colorImages'"), source.indexOf("'colorImages'") + 400_000))
      .find(Boolean) ?? null;
    const landing = document.querySelector('#landingImage, #imgBlkFront');
    return {
      gallerySource,
      landingImages: [landing?.getAttribute('data-old-hires'),
        ...(() => {
          try { return Object.keys(JSON.parse(landing?.getAttribute('data-a-dynamic-image') || '{}')); } catch { return []; }
        })(), landing?.getAttribute('src')],
      thumbnails: Array.from(document.querySelectorAll('#altImages li.imageThumbnail')).map(item => ({
        src: item.querySelector('img')?.getAttribute('src') ?? null,
        variant: /\bvariant-([A-Z0-9]+)\b/.exec(item.className)?.[1] ?? null,
      })),
      title: text(document.querySelector('#productTitle')),
      rating: text(document.querySelector('#averageCustomerReviews .a-icon-alt')),
      ratingCount: text(document.querySelector('#acrCustomerReviewText')),
      availability: text(document.querySelector('#availability .primary-availability-message, #availability')),
      offers,
    };
  });
  if (!raw.title) throw new ReadError('unexpected_layout');
  const offers = raw.offers.map(offer => {
    const delivery = new Map<string, { time: string; priceMinor: number | null; free: boolean; condition: string | null; cutoff: string | null; program: string | null }>();
    for (const option of offer.delivery) {
      const time = clean(option.time);
      if (!time) continue;
      const free = clean(option.price) === 'FREE';
      const entry = {
        time, priceMinor: free ? 0 : money(clean(option.price)), free,
        condition: clean(option.condition), cutoff: clean(option.cutoff), program: clean(option.program),
      };
      // The same option can appear twice, once with an order-by cutoff. Keep one, with the cutoff.
      const key = JSON.stringify([entry.time, entry.priceMinor, entry.condition, entry.program]);
      if (!delivery.get(key)?.cutoff) delivery.set(key, entry);
    }
    return {
      label: clean(offer.label),
      priceMinor: money(offer.price),
      listPriceMinor: money(offer.listPrice),
      prime: offer.prime,
      availability: clean(offer.availability),
      shipsFrom: clean(offer.shipsFrom),
      soldBy: clean(offer.soldBy),
      delivery: [...delivery.values()],
    };
  }).filter(offer => offer.priceMinor !== null || offer.delivery.length || offer.availability);
  return {
    asin,
    title: raw.title,
    url: 'https://www.amazon.com/dp/' + asin,
    images: productImages(galleryImages(raw.gallerySource), raw.landingImages, raw.thumbnails),
    currency: 'USD',
    rating: rating(raw.rating),
    ratingCount: count(raw.ratingCount),
    availability: clean(raw.availability),
    offers,
    observedAt: new Date().toISOString(),
  };
}

// The array after 'initial' in the image block's colorImages data. Amazon writes it either as a
// JSON literal or as a JSON string passed to A.$.parseJSON('...') with JavaScript escapes.
export function galleryImages(source: string | null): unknown[] {
  if (!source) return [];
  const initial = source.indexOf("'initial'");
  if (initial < 0) return [];
  let rest = source.slice(initial + "'initial'".length).replace(/^\s*:\s*/, '');
  const wrapped = /^A\.\$\.parseJSON\(\s*'/.exec(rest);
  if (wrapped) {
    let literal = '';
    for (let index = wrapped[0].length; index < rest.length; index++) {
      const character = rest[index];
      if (character === '\'') {
        rest = literal;
        break;
      }
      if (character !== '\\') {
        literal += character;
        continue;
      }
      const escaped = rest[++index];
      if (escaped === 'u' && /^[0-9a-fA-F]{4}$/.test(rest.slice(index + 1, index + 5))) {
        literal += String.fromCharCode(parseInt(rest.slice(index + 1, index + 5), 16));
        index += 4;
      } else {
        literal += escaped === 'n' ? '\n' : escaped === 't' ? '\t' : escaped;
      }
    }
    if (rest !== literal) return [];
  }
  if (!rest.startsWith('[')) return [];
  let depth = 0;
  let inString = false;
  for (let index = 0; index < rest.length; index++) {
    const character = rest[index];
    if (inString) {
      if (character === '\\') index++;
      else if (character === '"') inString = false;
    } else if (character === '"') inString = true;
    else if (character === '[') depth++;
    else if (character === ']' && --depth === 0) {
      try {
        const parsed: unknown = JSON.parse(rest.slice(0, index + 1));
        return Array.isArray(parsed) ? parsed : [];
      } catch {
        return [];
      }
    }
  }
  return [];
}

// Gallery images in page order, main image first. Falls back to the main image and the
// thumbnail strip when the gallery data is missing.
function productImages(gallery: unknown[], landing: (string | null | undefined)[], thumbnails: { src: string | null; variant: string | null }[]) {
  const images = new Map<string, { url: string; variant: string | null }>();
  const add = (value: unknown, variant: unknown) => {
    const url = productImageUrl(typeof value === 'string' ? value : null);
    if (url && !images.has(url)) images.set(url, { url, variant: typeof variant === 'string' ? variant : null });
  };
  for (const entry of gallery) {
    if (entry && typeof entry === 'object') {
      const image = entry as Record<string, unknown>;
      add(image.hiRes ?? image.large, image.variant);
    }
  }
  if (!images.size) {
    const main = landing.map(value => productImageUrl(value)).find(Boolean);
    add(main, 'MAIN');
    for (const thumbnail of thumbnails) {
      if (!(main && thumbnail.variant === 'MAIN')) add(thumbnail.src, thumbnail.variant);
    }
  }
  return [...images.values()];
}
