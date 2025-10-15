'use strict';

const https = require('https');

const COLUMN_GROUPS = {
  itemnumber: ['item number', 'item_number', 'item', 'inventory number', 'inventory_number', 'inventory #', 'inventory#', 'inventory id', 'inventoryid', 'inventory', 'sku', 'item id', 'itemid', 'item no', 'itemno', 'item #', 'barcode'],
  quantity: ['quantity', 'qty', 'qoh', 'on hand', 'onhand', 'stock', 'count'],
  cost: ['cost', 'price', 'amount', 'retail', 'retail price', 'retail_price', 'list price', 'list_price', 'current price', 'current_price', 'value'],
  description: ['description', 'desc', 'details', 'item description', 'item_description', 'item details', 'item_details', 'long description', 'long_description', 'short description', 'short_description'],
  title: ['title', 'name', 'item title', 'item_title'],
  buyerdescription: ['buyer description', 'buyer_description', 'buyer desc', 'buyer_desc'],
  location: ['location', 'loc', 'store', 'store location', 'store_location', 'department', 'section', 'area', 'bin'],
  category: ['category', 'cat', 'department', 'class']
};

const COLUMN_ALIAS_TO_CANONICAL = buildAliasMap(COLUMN_GROUPS);

function buildAliasMap(groups) {
  const map = {};
  Object.keys(groups).forEach(function (canonical) {
    map[canonical] = canonical;
    const aliases = groups[canonical];
    aliases.forEach(function (alias) {
      const normalized = normalizeColumnName(alias);
      if (!map[normalized]) {
        map[normalized] = canonical;
      }
    });
  });
  return map;
}

function normalizeColumnName(name) {
  if (!name && name !== 0) {
    return '';
  }
  return String(name)
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
    .replace(/\s+/g, '_');
}

function parseCsv(text) {
  if (!text) {
    return [];
  }

  var cleaned = String(text);
  if (cleaned.charCodeAt(0) === 0xfeff) {
    cleaned = cleaned.slice(1);
  }

  const rows = [];
  let current = [];
  let value = '';
  let inQuotes = false;

  for (let i = 0; i < cleaned.length; i += 1) {
    const char = cleaned[i];

    if (char === '"') {
      if (inQuotes && cleaned[i + 1] === '"') {
        value += '"';
        i += 1;
      } else {
        inQuotes = !inQuotes;
      }
      continue;
    }

    if (!inQuotes && (char === '\n' || char === '\r')) {
      if (char === '\r' && cleaned[i + 1] === '\n') {
        i += 1;
      }
      current.push(value);
      rows.push(current);
      current = [];
      value = '';
      continue;
    }

    if (!inQuotes && char === ',') {
      current.push(value);
      value = '';
      continue;
    }

    value += char;
  }

  if (value.length > 0 || current.length) {
    current.push(value);
  }
  if (current.length) {
    rows.push(current);
  }

  return rows.map(function (row) {
    return row.map(function (cell) {
      return typeof cell === 'string' ? cell.trim() : cell;
    });
  });
}

function createHeaderInfo(headerRow) {
  const headerInfo = {
    header: headerRow.slice(),
    expectedLength: headerRow.length,
    indexes: {},
    hasHeader: true
  };

  const map = {};
  for (let i = 0; i < headerRow.length; i += 1) {
    const rawName = headerRow[i];
    const normalized = normalizeColumnName(rawName);
    if (!normalized) {
      continue;
    }
    const canonical = COLUMN_ALIAS_TO_CANONICAL[normalized] || normalized;
    if (typeof map[canonical] !== 'number') {
      map[canonical] = i;
    }
    map[normalized] = i;
  }
  headerInfo.map = map;

  Object.keys(COLUMN_GROUPS).forEach(function (canonical) {
    const index = findIndexForCanonical(map, canonical);
    if (typeof index === 'number') {
      headerInfo.indexes[canonical] = index;
    }
  });

  return headerInfo;
}

function findIndexForCanonical(map, canonical) {
  if (typeof map[canonical] === 'number') {
    return map[canonical];
  }
  const aliases = COLUMN_GROUPS[canonical] || [];
  for (let i = 0; i < aliases.length; i += 1) {
    const normalized = normalizeColumnName(aliases[i]);
    if (typeof map[normalized] === 'number') {
      return map[normalized];
    }
  }
  return undefined;
}

function sanitizeRowLength(row, headerInfo) {
  const sanitized = row.map(function (cell) {
    if (cell === undefined || cell === null) {
      return '';
    }
    return String(cell).trim();
  });

  const expected = headerInfo.expectedLength;
  if (!expected) {
    return sanitized;
  }

  const costIndex = headerInfo.indexes.cost;
  if (typeof costIndex === 'number' && sanitized.length > expected) {
    const currentCost = sanitized[costIndex];
    const followingValue = sanitized[costIndex + 1];
    if (followingValue !== undefined && isNumeric(followingValue) && (!isNumeric(currentCost) || Number(currentCost) === 0)) {
      sanitized[costIndex] = followingValue;
      sanitized.splice(costIndex + 1, 1);
    }
  }

  if (sanitized.length > expected) {
    const overflow = sanitized.splice(expected);
    if (overflow.length) {
      const descIndex = headerInfo.indexes.description;
      const titleIndex = headerInfo.indexes.title;
      const targetIndex = typeof descIndex === 'number' ? descIndex : (typeof titleIndex === 'number' ? titleIndex : expected - 1);
      const overflowText = overflow.filter(Boolean).join(' ');
      if (overflowText) {
        sanitized[targetIndex] = (sanitized[targetIndex] ? sanitized[targetIndex] + ' ' : '') + overflowText;
      }
    }
  } else if (sanitized.length < expected) {
    while (sanitized.length < expected) {
      sanitized.push('');
    }
  }

  return sanitized;
}

function isNumeric(value) {
  if (value === undefined || value === null) {
    return false;
  }
  const str = String(value).replace(/[$,%]/g, '').trim();
  if (!str) {
    return false;
  }
  return !Number.isNaN(Number(str));
}

function parseQuantity(rawValue, defaultQuantity, meta, issues, severity) {
  const str = rawValue === undefined || rawValue === null ? '' : String(rawValue).trim();
  if (!str) {
    if (issues) {
      issues.push(createIssue(severity, 'MISSING_QUANTITY', 'Quantity missing; default applied.', meta));
    }
    return defaultQuantity;
  }
  const sanitized = str.replace(/[^0-9+\-\.]/g, '');
  if (!sanitized) {
    if (issues) {
      issues.push(createIssue(severity, 'INVALID_QUANTITY', 'Quantity not numeric; default applied.', meta));
    }
    return defaultQuantity;
  }
  const value = Number(sanitized);
  if (Number.isNaN(value)) {
    if (issues) {
      issues.push(createIssue(severity, 'INVALID_QUANTITY', 'Quantity not numeric; default applied.', meta));
    }
    return defaultQuantity;
  }
  const rounded = Math.max(0, Math.round(value));
  return rounded;
}

function parseCost(rawValue, defaultCost, meta, issues, severity) {
  const str = rawValue === undefined || rawValue === null ? '' : String(rawValue).trim();
  if (!str) {
    if (issues) {
      issues.push(createIssue(severity, 'MISSING_COST', 'Cost missing; default applied.', meta));
    }
    return defaultCost;
  }
  const sanitized = str.replace(/[^0-9+\-\.]/g, '');
  if (!sanitized) {
    if (issues) {
      issues.push(createIssue(severity, 'INVALID_COST', 'Cost not numeric; default applied.', meta));
    }
    return defaultCost;
  }
  const value = Number(sanitized);
  if (Number.isNaN(value)) {
    if (issues) {
      issues.push(createIssue(severity, 'INVALID_COST', 'Cost not numeric; default applied.', meta));
    }
    return defaultCost;
  }
  return Number(value.toFixed(2));
}

function formatCurrency(amount) {
  const safe = typeof amount === 'number' && !Number.isNaN(amount) ? amount : 0;
  return '$' + safe.toFixed(2);
}

function cleanDescription(text) {
  if (!text) {
    return '';
  }
  return String(text)
    .replace(/\r\n|\r|\n/g, ' ')
    .replace(/[\u0095\u2022]/g, '•')
    .replace(/\s{2,}/g, ' ')
    .replace(/ nan /gi, ' ')
    .trim();
}

function createIssue(severity, code, message, meta) {
  const issue = {
    severity: severity || 'warning',
    code: code,
    message: message
  };
  if (meta) {
    if (meta.storeId) {
      issue.storeId = meta.storeId;
    }
    if (meta.storeName) {
      issue.storeName = meta.storeName;
    }
    if (meta.itemNumber) {
      issue.itemNumber = meta.itemNumber;
    }
    if (meta.rowNumber) {
      issue.rowNumber = meta.rowNumber;
    }
  }
  return issue;
}

function gatherDescriptionParts(row, headerInfo) {
  const parts = [];
  const seen = {};
  const keys = ['description', 'title', 'buyerdescription'];
  for (let i = 0; i < keys.length; i += 1) {
    const key = keys[i];
    const index = headerInfo.indexes[key];
    if (typeof index === 'number') {
      const value = row[index];
      if (value && !seen[index]) {
        parts.push(value);
        seen[index] = true;
      }
    }
  }
  if (!parts.length) {
    for (let idx = 0; idx < row.length; idx += 1) {
      if (!seen[idx]) {
        const value = row[idx];
        if (value) {
          parts.push(value);
        }
      }
    }
  }
  return parts;
}

function isLikelyItemNumber(value) {
  if (value === undefined || value === null) {
    return false;
  }
  const str = String(value).trim();
  if (!str) {
    return false;
  }
  if (/^[-]+$/.test(str)) {
    return false;
  }
  if (str.length < 2) {
    return false;
  }
  if (str.toLowerCase() === 'none') {
    return false;
  }
  if (/^[A-Za-z0-9][A-Za-z0-9\-\.]*$/.test(str)) {
    return true;
  }
  if (/^[0-9]{3,}$/.test(str)) {
    return true;
  }
  return false;
}

function standardizeInventoryCsv(csvText, options) {
  const opts = options || {};
  const issues = [];
  const stats = {
    totalRows: 0,
    validRows: 0,
    skippedRows: 0
  };

  if (!csvText || !String(csvText).trim()) {
    issues.push(createIssue('error', 'EMPTY_DATA', 'CSV content is empty.', {
      storeId: opts.storeId,
      storeName: opts.storeName
    }));
    return { items: [], issues: issues, stats: stats };
  }

  const rows = parseCsv(csvText);
  if (!rows.length) {
    issues.push(createIssue('error', 'NO_ROWS', 'CSV content could not be parsed.', {
      storeId: opts.storeId,
      storeName: opts.storeName
    }));
    return { items: [], issues: issues, stats: stats };
  }

  let headerRow = rows.shift();
  if (headerRow.length) {
    headerRow[0] = headerRow[0].replace(/^\uFEFF/, '');
  }
  let headerInfo = createHeaderInfo(headerRow);

  if (typeof headerInfo.indexes.itemnumber !== 'number') {
    // No obvious header detected; create a synthetic header for two-column files.
    rows.unshift(headerRow);
    headerRow = ['Item Number', 'Description'];
    headerInfo = createHeaderInfo(headerRow);
  }

  const defaultQuantity = typeof opts.defaultQuantity === 'number' ? opts.defaultQuantity : 1;
  const defaultCost = typeof opts.defaultCost === 'number' ? opts.defaultCost : 0;
  const storeId = opts.storeId || 'UNKNOWN';
  const storeName = opts.storeName || storeId;
  const locationFallback = opts.defaultLocation || null;
  const missingQuantitySeverity = opts.missingQuantitySeverity || 'warning';
  const missingCostSeverity = opts.missingCostSeverity || 'warning';

  const items = [];
  let currentLocation = locationFallback;

  for (let i = 0; i < rows.length; i += 1) {
    const originalRow = rows[i];
    stats.totalRows += 1;
    const rowNumber = i + 2;
    const sanitized = sanitizeRowLength(originalRow, headerInfo);
    const itemIndex = headerInfo.indexes.itemnumber !== undefined ? headerInfo.indexes.itemnumber : 0;
    const rawItemNumber = sanitized[itemIndex];
    const itemNumber = rawItemNumber ? String(rawItemNumber).trim() : '';
    const locationIndex = headerInfo.indexes.location;
    const locationCell = typeof locationIndex === 'number' ? sanitized[locationIndex] : '';

    if (!itemNumber) {
      if (locationCell) {
        currentLocation = locationCell;
      } else {
        issues.push(createIssue('warning', 'MISSING_ITEM_NUMBER', 'Row is missing an item number.', {
          storeId: storeId,
          storeName: storeName,
          rowNumber: rowNumber
        }));
        stats.skippedRows += 1;
      }
      continue;
    }

    if (!isLikelyItemNumber(itemNumber)) {
      issues.push(createIssue('warning', 'INVALID_ITEM_NUMBER', 'Row has an invalid item number and was skipped.', {
        storeId: storeId,
        storeName: storeName,
        rowNumber: rowNumber,
        itemNumber: itemNumber
      }));
      stats.skippedRows += 1;
      continue;
    }

    const meta = {
      storeId: storeId,
      storeName: storeName,
      rowNumber: rowNumber,
      itemNumber: itemNumber
    };

    const quantityIndex = headerInfo.indexes.quantity;
    const costIndex = headerInfo.indexes.cost;
    const quantityRaw = typeof quantityIndex === 'number' ? sanitized[quantityIndex] : '';
    const costRaw = typeof costIndex === 'number' ? sanitized[costIndex] : '';
    const quantity = parseQuantity(quantityRaw, defaultQuantity, meta, issues, missingQuantitySeverity);
    const cost = parseCost(costRaw, defaultCost, meta, issues, missingCostSeverity);

    const descriptionParts = gatherDescriptionParts(sanitized, headerInfo);
    let description = cleanDescription(descriptionParts.join(' ').trim());
    if (!description) {
      issues.push(createIssue('warning', 'MISSING_DESCRIPTION', 'Description missing; placeholder applied.', meta));
      description = 'Item ' + itemNumber;
    }

    const categoryIndex = headerInfo.indexes.category;
    const category = typeof categoryIndex === 'number' ? sanitized[categoryIndex] : '';

    const itemLocation = locationCell || currentLocation || locationFallback;
    if (itemLocation) {
      currentLocation = itemLocation;
    }

    const item = {
      itemNumber: itemNumber,
      quantity: quantity,
      cost: cost,
      costDisplay: formatCurrency(cost),
      description: description,
      storeId: storeId,
      storeName: storeName,
      location: itemLocation || null
    };

    if (category) {
      item.category = category;
    }

    item.searchText = buildSearchText(item);
    items.push(item);
    stats.validRows += 1;
  }

  return {
    items: items,
    issues: issues,
    stats: stats
  };
}

function buildSearchText(item) {
  const parts = [];
  if (item.itemNumber) {
    parts.push(item.itemNumber);
  }
  if (item.description) {
    parts.push(item.description);
  }
  if (item.category) {
    parts.push(item.category);
  }
  if (item.location) {
    parts.push(item.location);
  }
  if (item.storeId) {
    parts.push(item.storeId);
  }
  if (item.storeName) {
    parts.push(item.storeName);
  }
  return parts.join(' ').toLowerCase();
}

function buildInventoryIndex(items) {
  const normalizedItems = [];
  const storeSummaryMap = {};
  const itemByNumber = new Map();

  for (let i = 0; i < items.length; i += 1) {
    const source = items[i];
    const item = Object.assign({}, source);
    item.searchText = buildSearchText(item);
    normalizedItems.push(item);

    if (item.itemNumber) {
      itemByNumber.set(item.itemNumber.toLowerCase(), item);
    }

    const storeKey = (item.storeId || 'UNKNOWN').toLowerCase();
    if (!storeSummaryMap[storeKey]) {
      storeSummaryMap[storeKey] = {
        storeId: item.storeId || 'UNKNOWN',
        storeName: item.storeName || item.storeId || 'UNKNOWN',
        count: 0
      };
    }
    storeSummaryMap[storeKey].count += 1;
  }

  const stores = Object.keys(storeSummaryMap)
    .map(function (key) {
      return storeSummaryMap[key];
    })
    .sort(function (a, b) {
      return a.storeName.localeCompare(b.storeName);
    });

  return {
    items: normalizedItems,
    itemByNumber: itemByNumber,
    stores: stores
  };
}

function matchesStore(item, storeIdOrName) {
  if (!storeIdOrName) {
    return true;
  }
  const value = String(storeIdOrName).toLowerCase();
  if (value === 'all') {
    return true;
  }
  if (item.storeId && item.storeId.toLowerCase() === value) {
    return true;
  }
  if (item.storeName && item.storeName.toLowerCase() === value) {
    return true;
  }
  return false;
}

function executeSearch(index, params) {
  const cfg = params || {};
  const query = cfg.query ? String(cfg.query).trim() : '';
  const itemNumberQuery = cfg.itemNumber ? String(cfg.itemNumber).trim() : '';
  const storeFilter = cfg.storeId ? String(cfg.storeId).trim() : '';
  const pageSizeInput = Number(cfg.pageSize);
  const pageInput = Number(cfg.page);
  const pageSize = Number.isFinite(pageSizeInput) && pageSizeInput > 0 ? Math.min(pageSizeInput, 100) : 25;
  const page = Number.isFinite(pageInput) && pageInput > 0 ? Math.floor(pageInput) : 1;

  if (itemNumberQuery) {
    const direct = index.itemByNumber.get(itemNumberQuery.toLowerCase());
    if (direct && matchesStore(direct, storeFilter)) {
      return {
        items: [direct],
        total: 1,
        totalPages: 1,
        page: 1,
        pageSize: 1,
        directMatch: direct
      };
    }
  }

  let filtered = index.items;
  if (storeFilter) {
    filtered = filtered.filter(function (item) {
      return matchesStore(item, storeFilter);
    });
  }

  let directMatch = null;
  if (query) {
    const normalizedQuery = query.toLowerCase();
    directMatch = index.itemByNumber.get(normalizedQuery);
    filtered = filtered.filter(function (item) {
      return item.searchText.indexOf(normalizedQuery) !== -1;
    });
    if (directMatch && filtered.indexOf(directMatch) === -1 && matchesStore(directMatch, storeFilter)) {
      filtered = [directMatch].concat(filtered);
    }
  }

  const total = filtered.length;
  const totalPages = Math.max(1, Math.ceil(total / pageSize));
  const safePage = Math.min(Math.max(page, 1), totalPages);
  const startIndex = (safePage - 1) * pageSize;
  const items = filtered.slice(startIndex, startIndex + pageSize);

  return {
    items: items,
    total: total,
    totalPages: totalPages,
    page: safePage,
    pageSize: pageSize,
    directMatch: directMatch && matchesStore(directMatch, storeFilter) ? directMatch : null
  };
}

function collectDataSources(inputs) {
  const sources = [];
  if (inputs && Array.isArray(inputs.dataSources) && inputs.dataSources.length) {
    for (let i = 0; i < inputs.dataSources.length; i += 1) {
      const source = inputs.dataSources[i] || {};
      const storeId = source.storeId || source.store || ('store_' + (i + 1));
      const storeName = source.storeName || source.name || storeId;
      sources.push({
        storeId: storeId,
        storeName: storeName,
        csv: source.csv,
        url: source.url,
        defaultQuantity: typeof source.defaultQuantity === 'number' ? source.defaultQuantity : undefined,
        defaultCost: typeof source.defaultCost === 'number' ? source.defaultCost : undefined,
        defaultLocation: source.defaultLocation,
        missingQuantitySeverity: source.missingQuantitySeverity,
        missingCostSeverity: source.missingCostSeverity
      });
    }
    return sources;
  }

  if (inputs && typeof inputs.pslCsv === 'string') {
    sources.push({
      storeId: inputs.pslStoreId || 'PSL',
      storeName: inputs.pslStoreName || 'Port St. Lucie',
      csv: inputs.pslCsv
    });
  }
  if (inputs && typeof inputs.stuartCsv === 'string') {
    sources.push({
      storeId: inputs.stuartStoreId || 'STUART',
      storeName: inputs.stuartStoreName || 'Stuart',
      csv: inputs.stuartCsv
    });
  }
  if (inputs && typeof inputs.inventoryCsv === 'string') {
    sources.push({
      storeId: inputs.inventoryStoreId || 'DEFAULT',
      storeName: inputs.inventoryStoreName || 'Default',
      csv: inputs.inventoryCsv,
      defaultQuantity: typeof inputs.inventoryDefaultQuantity === 'number' ? inputs.inventoryDefaultQuantity : undefined,
      defaultCost: typeof inputs.inventoryDefaultCost === 'number' ? inputs.inventoryDefaultCost : undefined
    });
  }
  if (inputs && typeof inputs.newInventoryCsv === 'string') {
    sources.push({
      storeId: inputs.newInventoryStoreId || 'INTAKE',
      storeName: inputs.newInventoryStoreName || 'New Inventory',
      csv: inputs.newInventoryCsv,
      defaultQuantity: typeof inputs.newInventoryDefaultQuantity === 'number' ? inputs.newInventoryDefaultQuantity : 1,
      defaultCost: typeof inputs.newInventoryDefaultCost === 'number' ? inputs.newInventoryDefaultCost : 0,
      missingQuantitySeverity: 'info',
      missingCostSeverity: 'info'
    });
  }

  return sources;
}

function fetchUrlText(url) {
  return new Promise(function (resolve, reject) {
    https
      .get(url, function (res) {
        if (res.statusCode && res.statusCode >= 400) {
          reject(new Error('Request failed with status ' + res.statusCode + ' for ' + url));
          res.resume();
          return;
        }
        let data = '';
        res.on('data', function (chunk) {
          data += chunk;
        });
        res.on('end', function () {
          resolve(data);
        });
      })
      .on('error', function (err) {
        reject(err);
      });
  });
}

function loadDataSource(source) {
  if (source.csv && typeof source.csv === 'string') {
    return Promise.resolve(source.csv);
  }
  if (source.url) {
    return fetchUrlText(source.url);
  }
  return Promise.reject(new Error('No CSV content or URL provided for data source ' + (source.storeId || 'unknown')));
}

function logTrace(context, message) {
  if (!context) {
    return;
  }
  if (context.trace && typeof context.trace.debug === 'function') {
    context.trace.debug(message);
    return;
  }
  if (typeof context.log === 'function') {
    context.log(message);
  }
}

module.exports = async function (context, event) {
  const inputs = (event && event.inputs) || {};
  const sources = collectDataSources(inputs);
  const outputs = {};
  const diagnostics = [];

  if (!sources.length) {
    const message = 'No inventory data sources were provided to the custom code block.';
    outputs.error = message;
    if (!event.outputs) {
      event.outputs = {};
    }
    event.outputs = Object.assign({}, event.outputs, outputs);
    logTrace(context, message);
    return event;
  }

  const allItems = [];

  for (let i = 0; i < sources.length; i += 1) {
    const source = sources[i];
    try {
      const csv = await loadDataSource(source);
      const result = standardizeInventoryCsv(csv, source);
      if (result.issues && result.issues.length) {
        diagnostics.push.apply(diagnostics, result.issues);
      }
      if (result.items && result.items.length) {
        allItems.push.apply(allItems, result.items);
      }
    } catch (error) {
      diagnostics.push(
        createIssue('error', 'LOAD_FAILED', 'Failed to load inventory data: ' + error.message, {
          storeId: source.storeId,
          storeName: source.storeName
        })
      );
      logTrace(context, 'Inventory load failed for ' + source.storeId + ': ' + error.message);
    }
  }

  const index = buildInventoryIndex(allItems);
  const searchParams = {
    query: inputs.query || inputs.keyword || '',
    itemNumber: inputs.itemNumber || inputs.inventoryNumber || '',
    storeId: inputs.store || inputs.storeId || inputs.storeFilter || '',
    page: inputs.page,
    pageSize: inputs.pageSize
  };
  const searchResult = executeSearch(index, searchParams);

  outputs.results = searchResult.items;
  outputs.total = searchResult.total;
  outputs.totalPages = searchResult.totalPages;
  outputs.page = searchResult.page;
  outputs.pageSize = searchResult.pageSize;
  outputs.directMatch = searchResult.directMatch || null;
  outputs.availableStores = index.stores;
  outputs.issues = diagnostics;
  outputs.timestamp = new Date().toISOString();

  if (!event.outputs) {
    event.outputs = {};
  }
  event.outputs = Object.assign({}, event.outputs, outputs);

  if (event.variables) {
    event.variables.inventory_total = searchResult.total;
    event.variables.inventory_has_results = searchResult.total > 0;
  }

  return event;
};

module.exports.helpers = {
  parseCsv: parseCsv,
  standardizeInventoryCsv: standardizeInventoryCsv,
  buildInventoryIndex: buildInventoryIndex,
  executeSearch: executeSearch
};
