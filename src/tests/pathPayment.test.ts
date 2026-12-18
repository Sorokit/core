import {
  discoverPaths,
  calculateExchangeRate,
  optimizeRoutes,
  getRouteDiagnostics,
  PathPaymentRoute,
  PathDiscoveryOptions,
} from '../transaction/pathPayment';

// Mock Horizon server responses
const mockHorizonPaths = [
  {
    source_asset_type: 'native',
    source_asset_code: undefined,
    source_asset_issuer: undefined,
    source_amount: '100.0000000',
    destination_asset_type: 'credit_alphanum4',
    destination_asset_code: 'USD',
    destination_asset_issuer: 'GDUKMGUGDZQK6YHYA5Z6AY2G4XDSZPSZ3SW5UN3ARVMO6QSRDWP5YLEX',
    destination_amount: '95.0000000',
    path: [],
  },
  {
    source_asset_type: 'native',
    source_asset_code: undefined,
    source_asset_issuer: undefined,
    source_amount: '100.0000000',
    destination_asset_type: 'credit_alphanum4',
    destination_asset_code: 'USD',
    destination_asset_issuer: 'GDUKMGUGDZQK6YHYA5Z6AY2G4XDSZPSZ3SW5UN3ARVMO6QSRDWP5YLEX',
    destination_amount: '98.5000000',
    path: [
      {
        asset_type: 'credit_alphanum4',
        asset_code: 'EUR',
        asset_issuer: 'GBVKI23OQZCATEBILT43MC46DXV4A4O2P5Y5Z7Q5Y5Z7Q5Y5Z7Q5Y5Z7',
      },
    ],
  },
  {
    source_asset_type: 'native',
    source_asset_code: undefined,
    source_asset_issuer: undefined,
    source_amount: '100.0000000',
    destination_asset_type: 'credit_alphanum4',
    destination_asset_code: 'USD',
    destination_asset_issuer: 'GDUKMGUGDZQK6YHYA5Z6AY2G4XDSZPSZ3SW5UN3ARVMO6QSRDWP5YLEX',
    destination_amount: '99.2000000',
    path: [
      {
        asset_type: 'credit_alphanum4',
        asset_code: 'EUR',
        asset_issuer: 'GBVKI23OQZCATEBILT43MC46DXV4A4O2P5Y5Z7Q5Y5Z7Q5Y5Z7Q5Y5Z7',
      },
      {
        asset_type: 'credit_alphanum4',
        asset_code: 'GBP',
        asset_issuer: 'GCCATEBILT43MC46DXV4A4O2P5Y5Z7Q5Y5Z7Q5Y5Z7Q5Y5Z7Q5Y5Z7',
      },
    ],
  },
  {
    source_asset_type: 'native',
    source_asset_code: undefined,
    source_asset_issuer: undefined,
    source_amount: '100.0000000',
    destination_asset_type: 'credit_alphanum4',
    destination_asset_code: 'USD',
    destination_asset_issuer: 'GDUKMGUGDZQK6YHYA5Z6AY2G4XDSZPSZ3SW5UN3ARVMO6QSRDWP5YLEX',
    destination_amount: '97.0000000',
    path: [
      {
        asset_type: 'credit_alphanum4',
        asset_code: 'EUR',
        asset_issuer: 'GBVKI23OQZCATEBILT43MC46DXV4A4O2P5Y5Z7Q5Y5Z7Q5Y5Z7Q5Y5Z7',
      },
      {
        asset_type: 'credit_alphanum4',
        asset_code: 'GBP',
        asset_issuer: 'GCCATEBILT43MC46DXV4A4O2P5Y5Z7Q5Y5Z7Q5Y5Z7Q5Y5Z7Q5Y5Z7',
      },
      {
        asset_type: 'credit_alphanum4',
        asset_code: 'JPY',
        asset_issuer: 'GDDATEBILT43MC46DXV4A4O2P5Y5Z7Q5Y5Z7Q5Y5Z7Q5Y5Z7Q5Y5Z7',
      },
    ],
  },
];

const mockServer = {
  paths: jest.fn(),
};

jest.mock('@stellar/stellar-sdk', () => {
  const actual = jest.requireActual('@stellar/stellar-sdk');
  return {
    ...actual,
    Horizon: {
      ...actual.Horizon,
      Server: jest.fn().mockImplementation(() => mockServer),
    },
  };
});

describe('pathPayment route optimization', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockServer.paths.mockResolvedValue({
      records: mockHorizonPaths,
    });
  });

  describe('discoverPaths', () => {
    it('returns top N routes ranked by final amount received', async () => {
      const options: PathDiscoveryOptions = {
        sourceAsset: { type: 'native' },
        destinationAsset: {
          type: 'credit_alphanum4',
          code: 'USD',
          issuer: 'GDUKMGUGDZQK6YHYA5Z6AY2G4XDSZPSZ3SW5UN3ARVMO6QSRDWP5YLEX',
        },
        amount: '100',
        topN: 3,
      };

      const routes = await discoverPaths(options);

      expect(routes).toHaveLength(3);
      // Ranked by destination amount descending
      expect(parseFloat(routes[0].destinationAmount)).toBeGreaterThanOrEqual(
        parseFloat(routes[1].destinationAmount),
      );
      expect(parseFloat(routes[1].destinationAmount)).toBeGreaterThanOrEqual(
        parseFloat(routes[2].destinationAmount),
      );
      expect(routes[0].destinationAmount).toBe('99.2000000');
      expect(routes[1].destinationAmount).toBe('98.5000000');
      expect(routes[2].destinationAmount).toBe('97.0000000');
    });

    it('respects topN limit', async () => {
      const options: PathDiscoveryOptions = {
        sourceAsset: { type: 'native' },
        destinationAsset: {
          type: 'credit_alphanum4',
          code: 'USD',
          issuer: 'GDUKMGUGDZQK6YHYA5Z6AY2G4XDSZPSZ3SW5UN3ARVMO6QSRDWP5YLEX',
        },
        amount: '100',
        topN: 2,
      };

      const routes = await discoverPaths(options);

      expect(routes).toHaveLength(2);
    });

    it('returns empty array when no paths are found', async () => {
      mockServer.paths.mockResolvedValue({ records: [] });

      const options: PathDiscoveryOptions = {
        sourceAsset: { type: 'native' },
        destinationAsset: {
          type: 'credit_alphanum4',
          code: 'USD',
          issuer: 'GDUKMGUGDZQK6YHYA5Z6AY2G4XDSZPSZ3SW5UN3ARVMO6QSRDWP5YLEX',
        },
        amount: '100',
        topN: 5,
      };

      const routes = await discoverPaths(options);

      expect(routes).toEqual([]);
    });

    it('supports multi-leg paths up to 5 assets', async () => {
      const options: PathDiscoveryOptions = {
        sourceAsset: { type: 'native' },
        destinationAsset: {
          type: 'credit_alphanum4',
          code: 'USD',
          issuer: 'GDUKMGUGDZQK6YHYA5Z6AY2G4XDSZPSZ3SW5UN3ARVMO6QSRDWP5YLEX',
        },
        amount: '100',
        topN: 5,
        maxPathLength: 5,
      };

      const routes = await discoverPaths(options);

      // All routes should have at most 5 assets total (source + path + destination)
      for (const route of routes) {
        const totalAssets = route.path.length + 2;
        expect(totalAssets).toBeLessThanOrEqual(5);
      }

      // The 3-hop path should be present (source + 3 intermediate + destination = 5 assets)
      const longestRoute = routes.find((r) => r.path.length === 3);
      expect(longestRoute).toBeDefined();
      expect(longestRoute!.path.length + 2).toBe(5);
    });

    it('filters out paths exceeding max asset count', async () => {
      const tooLongPath = {
        ...mockHorizonPaths[3],
        path: [
          ...mockHorizonPaths[3].path,
          {
            asset_type: 'credit_alphanum4',
            asset_code: 'CHF',
            asset_issuer: 'GEEATEBILT43MC46DXV4A4O2P5Y5Z7Q5Y5Z7Q5Y5Z7Q5Y5Z7Q5Y5Z7',
          },
        ],
      };
      mockServer.paths.mockResolvedValue({
        records: [...mockHorizonPaths, tooLongPath],
      });

      const options: PathDiscoveryOptions = {
        sourceAsset: { type: 'native' },
        destinationAsset: {
          type: 'credit_alphanum4',
          code: 'USD',
          issuer: 'GDUKMGUGDZQK6YHYA5Z6AY2G4XDSZPSZ3SW5UN3ARVMO6QSRDWP5YLEX',
        },
        amount: '100',
        topN: 10,
        maxPathLength: 5,
      };

      const routes = await discoverPaths(options);

      for (const route of routes) {
        expect(route.path.length + 2).toBeLessThanOrEqual(5);
      }
    });
  });

  describe('calculateExchangeRate', () => {
    it('calculates exchange rate correctly', () => {
      const rate = calculateExchangeRate('100', '95');
      expect(rate).toBeCloseTo(0.95, 6);
    });

    it('handles higher destination amounts', () => {
      const rate = calculateExchangeRate('100', '125');
      expect(rate).toBeCloseTo(1.25, 6);
    });

    it('returns 0 when source amount is zero', () => {
      const rate = calculateExchangeRate('0', '95');
      expect(rate).toBe(0);
    });

    it('handles fractional amounts', () => {
      const rate = calculateExchangeRate('33.3333333', '50.0000000');
      expect(rate).toBeCloseTo(1.5, 5);
    });
  });

  describe('optimizeRoutes', () => {
    it('ranks routes by exchange rate descending', () => {
      const routes: PathPaymentRoute[] = [
        {
          sourceAsset: { type: 'native' },
          destinationAsset: {
            type: 'credit_alphanum4',
            code: 'USD',
            issuer: 'GDUKMGUGDZQK6YHYA5Z6AY2G4XDSZPSZ3SW5UN3ARVMO6QSRDWP5YLEX',
          },
          sourceAmount: '100',
          destinationAmount: '95',
          path: [],
          exchangeRate: 0.95,
          estimatedFee: '0.0000100',
        },
        {
          sourceAsset: { type: 'native' },
          destinationAsset: {
            type: 'credit_alphanum4',
            code: 'USD',
            issuer: 'GDUKMGUGDZQK6YHYA5Z6AY2G4XDSZPSZ3SW5UN3ARVMO6QSRDWP5YLEX',
          },
          sourceAmount: '100',
          destinationAmount: '99',
          path: [
            {
              type: 'credit_alphanum4',
              code: 'EUR',
              issuer: 'GBVKI23OQZCATEBILT43MC46DXV4A4O2P5Y5Z7Q5Y5Z7Q5Y5Z7Q5Y5Z7',
            },
          ],
          exchangeRate: 0.99,
          estimatedFee: '0.0000200',
        },
      ];

      const optimized = optimizeRoutes(routes);

      expect(optimized[0].exchangeRate).toBeGreaterThanOrEqual(optimized[1].exchangeRate);
      expect(optimized[0].destinationAmount).toBe('99');
    });

    it('accounts for fees when ranking', () => {
      const routes: PathPaymentRoute[] = [
        {
          sourceAsset: { type: 'native' },
          destinationAsset: {
            type: 'credit_alphanum4',
            code: 'USD',
            issuer: 'GDUKMGUGDZQK6YHYA5Z6AY2G4XDSZPSZ3SW5UN3ARVMO6QSRDWP5YLEX',
          },
          sourceAmount: '100',
          destinationAmount: '99.0000000',
          path: [],
          exchangeRate: 0.99,
          estimatedFee: '0.5000000',
        },
        {
          sourceAsset: { type: 'native' },
          destinationAsset: {
            type: 'credit_alphanum4',
            code: 'USD',
            issuer: 'GDUKMGUGDZQK6YHYA5Z6AY2G4XDSZPSZ3SW5UN3ARVMO6QSRDWP5YLEX',
          },
          sourceAmount: '100',
          destinationAmount: '98.9000000',
          path: [],
          exchangeRate: 0.989,
          estimatedFee: '0.0000100',
        },
      ];

      const optimized = optimizeRoutes(routes);

      // Route with lower fee should rank higher when net amounts are considered
      expect(optimized[0].estimatedFee).toBe('0.0000100');
    });
  });

  describe('getRouteDiagnostics', () => {
    it('returns diagnostics for a route', () => {
      const route: PathPaymentRoute = {
        sourceAsset: { type: 'native' },
        destinationAsset: {
          type: 'credit_alphanum4',
          code: 'USD',
          issuer: 'GDUKMGUGDZQK6YHYA5Z6AY2G4XDSZPSZ3SW5UN3ARVMO6QSRDWP5YLEX',
        },
        sourceAmount: '100',
        destinationAmount: '99.2',
        path: [
          {
            type: 'credit_alphanum4',
            code: 'EUR',
            issuer: 'GBVKI23OQZCATEBILT43MC46DXV4A4O2P5Y5Z7Q5Y5Z7Q5Y5Z7Q5Y5Z7',
          },
          {
            type: 'credit_alphanum4',
            code: 'GBP',
            issuer: 'GCCATEBILT43MC46DXV4A4O2P5Y5Z7Q5Y5Z7Q5Y5Z7Q5Y5Z7Q5Y5Z7',
          },
        ],
        exchangeRate: 0.992,
        estimatedFee: '0.0000300',
      };

      const diagnostics = getRouteDiagnostics(route);

      expect(diagnostics).toBeDefined();
      expect(diagnostics.hopCount).toBe(3);
      expect(diagnostics.assetCount).toBe(4);
      expect(diagnostics.exchangeRate).toBeCloseTo(0.992, 6);
      expect(diagnostics.estimatedFee).toBe('0.0000300');
      expect(diagnostics.netAmount).toBeDefined();
      expect(diagnostics.pathDescription).toBeDefined();
      expect(typeof diagnostics.pathDescription).toBe('string');
    });

    it('includes all assets in path description', () => {
      const route: PathPaymentRoute = {
        sourceAsset: { type: 'native' },
        destinationAsset: {
          type: 'credit_alphanum4',
          code: 'USD',
          issuer: 'GDUKMGUGDZQK6YHYA5Z6AY2G4XDSZPSZ3SW5UN3ARVMO6QSRDWP5YLEX',
        },
        sourceAmount: '100',
        destinationAmount: '99.2',
        path: [
          {
            type: 'credit_alphanum4',
            code: 'EUR',
            issuer: 'GBVKI23OQZCATEBILT43MC46DXV4A4O2P5Y5Z7Q5Y5Z7Q5Y5Z7Q5Y5Z7',
          },
        ],
        exchangeRate: 0.992,
        estimatedFee: '0.0000200',
      };

      const diagnostics = getRouteDiagnostics(route);

      expect(diagnostics.pathDescription).toContain('XLM');
      expect(diagnostics.pathDescription).toContain('EUR');
      expect(diagnostics.pathDescription).toContain('USD');
    });

    it('computes net amount after fees', () => {
      const route: PathPaymentRoute = {
        sourceAsset: { type: 'native' },
        destinationAsset: {
          type: 'credit_alphanum4',
          code: 'USD',
          issuer: 'GDUKMGUGDZQK6YHYA5Z6AY2G4XDSZPSZ3SW5UN3ARVMO6QSRDWP5YLEX',
        },
        sourceAmount: '100',
        destinationAmount: '99',
        path: [],
        exchangeRate: 0.99,
        estimatedFee: '1.0000000',
      };

      const diagnostics = getRouteDiagnostics(route);

      expect(parseFloat(diagnostics.netAmount)).toBeCloseTo(98, 5);
    });
  });
});