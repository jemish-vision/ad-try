import fs from 'fs';
import path from 'path';
import { productPerformanceTourConfig } from './productPerformanceTour';
import { productListDrawerTourConfig, productListTourConfig } from './productListTour';
import { fbaPlanningTourConfig } from './fbaPlanningTour';
import { inventoryTourConfig } from './inventoryTour';
import { ordersTourConfig } from './ordersTour';
import { orderReportTourConfig } from './orderReportTour';
import { tourRegistry } from '../TourRegistry';

const localeCodes = ['de', 'en', 'es', 'fr', 'hi', 'it', 'ja', 'pt', 'zh'];
const vendorTourConfigs = [
    productPerformanceTourConfig,
    productListTourConfig,
    productListDrawerTourConfig,
    fbaPlanningTourConfig,
    inventoryTourConfig,
    ordersTourConfig,
    orderReportTourConfig,
];

const vendorPurchaseOrderLabels = [
    'Purchase Order Details',
    'Purchase Order Summary',
    'Amazon Fulfillment Center (Ship-To)',
    'Wholesale PO Summary',
    'PO Line Items',
    'Line Items',
    'Total Ordered Units',
    'Total Net Cost',
    'Net Cost',
    'Line Total',
    'Delivery Window',
];

const expectedTranslationKeys = [...new Set([
    ...vendorTourConfigs.flatMap((config) => [
        config.vendorTitle || config.title,
        ...config.steps
            .filter((step) => !step.sellerOnly)
            .flatMap((step) => [
                step.vendorTitle || step.title,
                step.vendorContent || step.content,
            ].filter(Boolean)),
    ]),
    ...vendorPurchaseOrderLabels,
])];

beforeEach(() => {
    localStorage.clear();
});

test('registers shared seller steps and a vendor-only sales sync step', () => {
    localStorage.setItem('profile', JSON.stringify({ profile: { type: 'seller' } }));
    const sellerTour = tourRegistry.getTour('product-performance');
    expect(sellerTour.steps.some((step) => step.vendorOnly)).toBe(false);

    localStorage.setItem('profile', JSON.stringify({ profile: { type: 'vendor' } }));
    const vendorTour = tourRegistry.getTour('product-performance');
    expect(vendorTour.steps.some((step) => step.title === 'Sync Vendor Sales')).toBe(true);
    expect(vendorTour.steps.length).toBe(sellerTour.steps.length + 1);
});

test('uses vendor-specific copy in the vendor product tours', () => {
    localStorage.setItem('profile', JSON.stringify({ profile: { type: 'vendor' } }));

    vendorTourConfigs.forEach((config) => {
        const vendorTour = tourRegistry.getTour(config.id);
        expect(vendorTour.title).toBe(config.vendorTitle || config.title);
        config.steps.filter((step) => step.vendorTitle || step.vendorContent).forEach((step) => {
            const vendorStep = vendorTour.steps.find(({ target }) => target === step.target);
            expect(vendorStep).toBeDefined();
            expect(vendorStep.title).toBe(step.vendorTitle || step.title);
            expect(vendorStep.content).toBe(step.vendorContent || step.content);
        });
    });
});

test.each(localeCodes)('provides complete product tour translations for %s', (locale) => {
    const translations = JSON.parse(
        fs.readFileSync(path.resolve(__dirname, `../../locales/${locale}.json`), 'utf8')
    );

    expectedTranslationKeys.forEach((key) => {
        expect(translations[key]).toBeTruthy();
        if (locale !== 'en') {
            expect(translations[key]).not.toBe(key);
        }
    });
});
