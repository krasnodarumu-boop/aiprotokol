const express = require('express');
const path = require('path');
const fs = require('fs');
const cors = require('cors');
const multer = require('multer');
const { Pool } = require('pg');
const pdfParse = require('pdf-parse');
const PDFParser = require('pdf2json');
const { createWorker } = require('tesseract.js');
const OpenAI = require('openai');

// ===== ЗАГРУЗКА ПЕРЕМЕННЫХ ОКРУЖЕНИЯ =====
require('dotenv').config();

// ===== КОНФИГУРАЦИЯ =====
const { 
    CROP_REQUIREMENTS, 
    PARAMETER_SYNONYMS, 
    DEFAULT_STANDARDS, 
    DEFAULT_TR15_INDICATORS,
    METHOD_INFO,
    FOOD_LIMITS,
    FEED_LIMITS,
    PESTICIDE_INFO
} = require('./config');

const app = express();
const PORT = process.env.PORT || 3000;

// ===== ПРОВЕРКА ПЕРЕМЕННЫХ =====
console.log('🔍 Проверка переменных окружения:');
console.log(`   - DATABASE_URL: ${process.env.DATABASE_URL ? '✅' : '❌'}`);
console.log(`   - OPENROUTER_API_KEY: ${process.env.OPENROUTER_API_KEY ? '✅' : '❌'}`);
console.log(`   - Культур в базе: ${Object.keys(CROP_REQUIREMENTS).length}`);

if (!process.env.DATABASE_URL) {
    console.error('❌ Ошибка: DATABASE_URL не задан!');
    process.exit(1);
}

// ===== ИНИЦИАЛИЗАЦИЯ OPENROUTER =====
let openrouter = null;
let aiEnabled = false;

if (process.env.OPENROUTER_API_KEY && process.env.OPENROUTER_API_KEY.startsWith('sk-or-v1-')) {
    try {
        openrouter = new OpenAI({
            baseURL: 'https://openrouter.ai/api/v1',
            apiKey: process.env.OPENROUTER_API_KEY,
            defaultHeaders: {
                'HTTP-Referer': process.env.SITE_URL || 'http://localhost:3000',
                'X-Title': process.env.SITE_NAME || 'Protocol Analyzer',
            }
        });
        aiEnabled = true;
        console.log('✅ OpenRouter инициализирован');
    } catch (err) {
        console.error('❌ Ошибка OpenRouter:', err.message);
        aiEnabled = false;
    }
} else {
    console.log('⚠️ OpenRouter не настроен');
}

// ===== ПОДКЛЮЧЕНИЕ К БАЗЕ =====
const pool = new Pool({
    connectionString: process.env.DATABASE_URL,
    ssl: process.env.NODE_ENV === 'production' ? { rejectUnauthorized: false } : false,
    connectionTimeoutMillis: 10000,
});

app.use(cors());
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

const upload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: 50 * 1024 * 1024 }
});

// ============================================================
// 1. ИЗВЛЕЧЕНИЕ ТЕКСТА ИЗ PDF
// ============================================================

async function extractTextFromPDF(pdfBuffer) {
    let text = '';
    let extractedBy = 'pdf-parse';
    let ocrUsed = false;
    
    try {
        // Пробуем pdf-parse
        const data = await pdfParse(pdfBuffer);
        text = data.text || '';
        console.log(`📄 pdf-parse: ${text.length} символов`);
        
        // Проверка на русский текст
        const russianChars = (text.match(/[а-яА-ЯёЁ]/g) || []).length;
        
        // Если мало русского текста - пробуем pdf2json
        if (text.length < 500 || russianChars < 50) {
            console.log('🔄 Пробуем pdf2json...');
            const pdf2jsonText = await extractWithPdf2Json(pdfBuffer);
            if (pdf2jsonText && pdf2jsonText.length > text.length) {
                text = pdf2jsonText;
                extractedBy = 'pdf2json';
                console.log(`📄 pdf2json: ${text.length} символов`);
            }
        }
        
        // Если всё ещё мало - OCR
        const russianCharsAfter = (text.match(/[а-яА-ЯёЁ]/g) || []).length;
        if (text.length < 300 || russianCharsAfter < 30) {
            console.log('🔄 Пробуем OCR...');
            try {
                const ocrText = await extractWithOCR(pdfBuffer);
                if (ocrText && ocrText.length > text.length) {
                    text = ocrText;
                    extractedBy = 'ocr';
                    ocrUsed = true;
                    console.log(`📄 OCR: ${text.length} символов`);
                }
            } catch (ocrErr) {
                console.log('⚠️ OCR не сработал:', ocrErr.message);
            }
        }
        
        text = cleanExtractedText(text);
        return { text, extractedBy, ocrUsed };
    } catch (err) {
        console.error('❌ Ошибка извлечения:', err.message);
        return { text: '', extractedBy: 'error', ocrUsed: false };
    }
}

function extractWithPdf2Json(pdfBuffer) {
    return new Promise((resolve) => {
        const pdfParser = new PDFParser(null, 1);
        let resultText = '';
        
        pdfParser.on('pdfParser_dataError', (err) => {
            console.error('pdf2json ошибка:', err);
            resolve('');
        });
        
        pdfParser.on('pdfParser_dataReady', (pdfData) => {
            try {
                if (pdfData && pdfData.Pages) {
                    for (const page of pdfData.Pages) {
                        if (page.Texts) {
                            for (const textItem of page.Texts) {
                                if (textItem.R) {
                                    for (const line of textItem.R) {
                                        if (line.T) {
                                            let decoded = decodeURIComponent(line.T);
                                            resultText += decoded + ' ';
                                        }
                                    }
                                }
                            }
                            resultText += '\n';
                        }
                    }
                }
                resolve(resultText);
            } catch (err) {
                console.error('Ошибка pdf2json:', err);
                resolve('');
            }
        });
        
        pdfParser.parseBuffer(pdfBuffer);
    });
}

async function extractWithOCR(pdfBuffer) {
    const tempPath = path.join(__dirname, 'temp_ocr.pdf');
    fs.writeFileSync(tempPath, pdfBuffer);
    
    try {
        const worker = await createWorker('rus');
        const { data: { text } } = await worker.recognize(tempPath);
        await worker.terminate();
        fs.unlinkSync(tempPath);
        return text;
    } catch (err) {
        if (fs.existsSync(tempPath)) fs.unlinkSync(tempPath);
        throw err;
    }
}

function cleanExtractedText(text) {
    if (!text) return '';
    let cleaned = text.replace(/\s+/g, ' ');
    cleaned = cleaned.replace(/([а-яА-ЯёЁ])\- ([а-яА-ЯёЁ])/gi, '$1$2');
    cleaned = cleaned.replace(/[^\x00-\x7Fа-яА-ЯёЁ0-9\s.,:;%±()\-\/]/g, ' ').replace(/\s+/g, ' ');
    return cleaned;
}

// ============================================================
// 2. РАСШИРЕННЫЙ ПАРСИНГ ТАБЛИЦ И ЗНАЧЕНИЙ
// ============================================================

function parseTableData(text) {
    const results = [];
    const lines = text.split('\n');
    
    // Паттерны для поиска показателей в таблицах
    // Ищем строки вида: "Свинец, мг/кг ... 0,0298 ... 0,5 ... ±0,0107"
    const patterns = [
        // Паттерн с погрешностью: "Свинец, мг/кг ... 0,0298 ... ±0,0107"
        /([А-Яа-я\s\-\(\)]+)[,;:]?\s*(мг\/кг|г\/кг|мкг\/кг|ppb|ppm|%|Бк\/кг|экз\/кг)\s*[\d\.,]+\s*([\d.,]+)\s*[±]\s*([\d.,]+)/gi,
        // Паттерн с "менее": "Менее 0,025"
        /([А-Яа-я\s\-\(\)]+)[,;:]?\s*(мг\/кг|г\/кг|мкг\/кг|ppb|ppm|%|Бк\/кг|экз\/кг)\s*менее\s*([\d.,]+)/gi,
        // Паттерн с "не обнаружено"
        /([А-Яа-я\s\-\(\)]+)[,;:]?\s*(мг\/кг|г\/кг|мкг\/кг|ppb|ppm|%|Бк\/кг|экз\/кг)\s*не\s*обнаружено/gi,
        // Простой паттерн: "Показатель значение ед"
        /([А-Яа-я\s\-\(\)]+)[,;:]?\s*([\d.,]+)\s*(мг\/кг|г\/кг|мкг\/кг|ppb|ppm|%|Бк\/кг|экз\/кг)/gi,
    ];
    
    // Собираем все найденные показатели
    const foundParams = new Map();
    
    for (const pattern of patterns) {
        let match;
        const tempPattern = new RegExp(pattern);
        while ((match = tempPattern.exec(text)) !== null) {
            const paramName = match[1].trim();
            const unit = match[2] || match[3] || '';
            const value = match[3] ? parseFloat(match[3].replace(',', '.')) : 
                          match[4] ? parseFloat(match[4].replace(',', '.')) : null;
            const uncertainty = match[4] && match[4].match(/[\d.,]+/) ? parseFloat(match[4].replace(',', '.')) : null;
            
            // Определяем статус
            let status = 'normal';
            let displayValue = value;
            let isLessThan = false;
            
            if (match[0].toLowerCase().includes('менее')) {
                status = 'less_than';
                isLessThan = true;
                displayValue = value;
            } else if (match[0].toLowerCase().includes('не обнаружено')) {
                status = 'not_detected';
                displayValue = 0;
            }
            
            // Сохраняем только если значение валидное
            if (paramName && (value !== null || status === 'not_detected')) {
                // Нормализуем имя параметра
                const normalizedName = normalizeParameterName(paramName);
                if (normalizedName) {
                    if (!foundParams.has(normalizedName) || 
                        (foundParams.get(normalizedName).status === 'not_detected' && status !== 'not_detected')) {
                        foundParams.set(normalizedName, {
                            name: normalizedName,
                            originalName: paramName,
                            value: displayValue,
                            unit: unit,
                            uncertainty: uncertainty,
                            status: status,
                            isLessThan: isLessThan,
                            matchedText: match[0]
                        });
                    }
                }
            }
        }
    }
    
    // Также ищем значения в формате таблицы из протоколов
    // Например: "Свинец 0,0298 ±0,0107"
    const tablePattern = /([А-Яа-я\s\-\(\)]+)\s+([\d.,]+)\s*[±]?\s*([\d.,]+)?\s*(мг\/кг|г\/кг|мкг\/кг|ppb|ppm|%|Бк\/кг|экз\/кг)?/gi;
    let match;
    while ((match = tablePattern.exec(text)) !== null) {
        const paramName = match[1].trim();
        const value = parseFloat(match[2].replace(',', '.'));
        const uncertainty = match[3] ? parseFloat(match[3].replace(',', '.')) : null;
        const unit = match[4] || '';
        
        if (paramName && !isNaN(value)) {
            const normalizedName = normalizeParameterName(paramName);
            if (normalizedName && !foundParams.has(normalizedName)) {
                foundParams.set(normalizedName, {
                    name: normalizedName,
                    originalName: paramName,
                    value: value,
                    unit: unit,
                    uncertainty: uncertainty,
                    status: 'normal',
                    isLessThan: false,
                    matchedText: match[0]
                });
            }
        }
    }
    
    return Array.from(foundParams.values());
}

function normalizeParameterName(name) {
    const nameLower = name.toLowerCase().trim();
    
    // Карта соответствий
    const mapping = {
        'свинец': 'свинец',
        'свинца': 'свинец',
        'pb': 'свинец',
        'мышьяк': 'мышьяк',
        'мышьяка': 'мышьяк',
        'as': 'мышьяк',
        'кадмий': 'кадмий',
        'кадмия': 'кадмий',
        'cd': 'кадмий',
        'ртуть': 'ртуть',
        'ртути': 'ртуть',
        'hg': 'ртуть',
        'афлатоксин в1': 'афлатоксин В1',
        'афлатоксин b1': 'афлатоксин В1',
        'афлатоксин': 'афлатоксин В1',
        'дезоксиниваленол': 'ДОН',
        'дон': 'ДОН',
        'вомитоксин': 'ДОН',
        'т-2 токсин': 'Т-2 токсин',
        'т2 токсин': 'Т-2 токсин',
        'токсин т-2': 'Т-2 токсин',
        'зеараленон': 'зеараленон',
        'zen': 'зеараленон',
        'охратоксин а': 'охратоксин А',
        'охратоксин a': 'охратоксин А',
        'ота': 'охратоксин А',
        'фумонизин': 'фумонизин',
        'ддт': 'ДДТ и метаболиты',
        'дихлордифенилтрихлорэтан': 'ДДТ и метаболиты',
        'ддт и его метаболиты': 'ДДТ и метаболиты',
        'гхцг': 'ГХЦГ',
        'гексахлорциклогексан': 'ГХЦГ',
        'линдан': 'ГХЦГ',
        'гексахлорбензол': 'гексахлорбензол',
        'гхб': 'гексахлорбензол',
        '2,4-д': '2,4-Д',
        '2,4-d': '2,4-Д',
        'цезий-137': 'цезий-137',
        'cs-137': 'цезий-137',
        'цезий 137': 'цезий-137',
        'стронций-90': 'стронций-90',
        'sr-90': 'стронций-90',
        'стронций 90': 'стронций-90',
        'влажность': 'влажность',
        'влага': 'влажность',
        'запах': 'запах',
        'цвет': 'цвет',
        'сорная примесь': 'сорная примесь',
        'зерновая примесь': 'зерновая примесь',
        'фузариозные зерна': 'фузариозные зерна',
        'зараженность вредителями': 'зараженность вредителями',
        'заражённость вредителями': 'зараженность вредителями',
        'гмо': 'ГМО',
        'генетически модифицированные': 'ГМО',
        'клейковина': 'клейковина',
        'стекловидность': 'стекловидность',
        'число падения': 'число падения',
        'натура зерна': 'натура зерна',
        'натура': 'натура зерна',
        'белок': 'белок',
        'протеин': 'белок',
        'крахмал': 'крахмал',
        'масличность': 'масличность',
        'клетчатка': 'клетчатка',
        'зола': 'зола',
        'ртутьорганические пестициды': 'ртутьорганические пестициды',
        'фосфорорганические пестициды': 'фосфорорганические пестициды',
        'бенз(а)пирен': 'бенз(а)пирен',
        'бензапирен': 'бенз(а)пирен',
        'спорынья': 'спорынья',
        'горчак': 'горчак ползучий',
        'софора': 'софора лисохвостная',
        'вязель': 'вязель разноцветный',
        'гелиотроп': 'гелиотроп опушенноплодный',
        'триходесма': 'триходесма седая',
        'головневые': 'головневые зерна'
    };
    
    // Прямое совпадение
    if (mapping[nameLower]) return mapping[nameLower];
    
    // Поиск по частичному совпадению
    for (const [key, value] of Object.entries(mapping)) {
        if (nameLower.includes(key) || key.includes(nameLower)) {
            return value;
        }
    }
    
    return null;
}

// ============================================================
// 3. ПОИСК ЛИМИТОВ И ПРОВЕРКА СООТВЕТСТВИЯ
// ============================================================

function findLimit(paramName, purpose) {
    const limits = purpose === 'food' ? FOOD_LIMITS : FEED_LIMITS;
    return limits[paramName] || null;
}

function checkValueAgainstLimit(paramName, value, purpose, isLessThan) {
    const limit = findLimit(paramName, purpose);
    
    if (limit === null) {
        return { status: 'unknown', message: 'Норматив не найден', limit: null };
    }
    
    // Если значение "менее X" - считаем, что соответствует
    if (isLessThan) {
        return { 
            status: 'passed', 
            message: 'Соответствует (менее нормы)', 
            limit: limit,
            deviation: null
        };
    }
    
    const isExceeded = value > limit;
    
    return {
        status: isExceeded ? 'exceeded' : 'passed',
        limit: limit,
        value: value,
        deviation: isExceeded ? ((value - limit) / limit * 100).toFixed(1) : null,
        message: isExceeded ? `Превышение в ${((value - limit) / limit * 100).toFixed(1)}%` : 'Соответствует норме'
    };
}

// ============================================================
// 4. ПРОВЕРКА НАЛИЧИЯ ОБЯЗАТЕЛЬНЫХ ПОКАЗАТЕЛЕЙ
// ============================================================

function checkRequiredIndicators(foundParams, cropId, purpose) {
    const cropData = CROP_REQUIREMENTS[cropId];
    if (!cropData) return { missing: [], found: [], total: 0 };
    
    const required = cropData[purpose]?.required || [];
    const foundNames = foundParams.map(p => p.name);
    
    const missing = required.filter(req => !foundNames.includes(req));
    const found = required.filter(req => foundNames.includes(req));
    
    return {
        missing: missing,
        found: found,
        total: required.length,
        foundCount: found.length,
        missingCount: missing.length
    };
}

// ============================================================
// 5. ПРОВЕРКА ПОГРЕШНОСТИ (если требуется методикой)
// ============================================================

function checkUncertainty(foundParams) {
    const results = [];
    const violations = [];
    
    // Параметры, для которых требуется погрешность
    const requiresUncertainty = [
        'свинец', 'кадмий', 'мышьяк', 'ртуть',
        'афлатоксин В1', 'ДОН', 'зеараленон', 'Т-2 токсин', 'охратоксин А',
        'цезий-137', 'стронций-90',
        'ДДТ и метаболиты', 'ГХЦГ', 'гексахлорбензол', '2,4-Д', 'бенз(а)пирен',
        'фосфорорганические пестициды', 'ртутьорганические пестициды'
    ];
    
    for (const param of foundParams) {
        if (requiresUncertainty.includes(param.name) && param.status !== 'not_detected') {
            if (!param.uncertainty) {
                violations.push({
                    parameter: param.name,
                    value: param.value,
                    unit: param.unit,
                    issue: 'Результат указан без погрешности измерений',
                    recommendation: 'Укажите погрешность в формате "значение ± погрешность"'
                });
            } else {
                results.push({
                    parameter: param.name,
                    value: param.value,
                    uncertainty: param.uncertainty,
                    status: 'passed'
                });
            }
        }
    }
    
    return {
        hasViolations: violations.length > 0,
        violations: violations,
        results: results,
        summary: violations.length > 0 
            ? `❌ ${violations.length} показателей без погрешности`
            : '✅ Все показатели имеют указанную погрешность'
    };
}

// ============================================================
// 6. ОПРЕДЕЛЕНИЕ КУЛЬТУРЫ
// ============================================================

function detectCrop(text) {
    const textLower = text.toLowerCase();
    const cropScores = {};
    
    for (const [cropId, cropData] of Object.entries(CROP_REQUIREMENTS)) {
        let score = 0;
        const keywords = cropData.searchKeywords || [];
        
        for (const kw of keywords) {
            if (textLower.includes(kw.toLowerCase())) {
                score += 10;
            }
        }
        
        const cropNameLower = cropData.name.toLowerCase();
        if (textLower.includes(`зерно ${cropNameLower}`) || textLower.includes(`${cropNameLower} зерно`)) {
            score += 20;
        }
        
        cropScores[cropId] = score;
    }
    
    let bestCrop = 'wheat';
    let bestScore = 0;
    
    for (const [cropId, score] of Object.entries(cropScores)) {
        if (score > bestScore) {
            bestScore = score;
            bestCrop = cropId;
        }
    }
    
    console.log(`🌾 Культура: ${bestCrop} (скор: ${bestScore})`);
    
    if (bestScore < 5) return 'wheat';
    return bestCrop;
}

// ============================================================
// 7. ОПРЕДЕЛЕНИЕ ЦЕЛИ
// ============================================================

function detectPurpose(text) {
    const textLower = text.toLowerCase();
    
    if (textLower.includes('пищевые') || textLower.includes('продовольственные') || 
        textLower.includes('на пищевые') || textLower.includes('для пищевых')) {
        return 'food';
    }
    
    if (textLower.includes('кормовые') || textLower.includes('фуражные') || 
        textLower.includes('на кормовые') || textLower.includes('для кормов')) {
        return 'feed';
    }
    
    // По умолчанию - пищевая
    return 'food';
}

// ============================================================
// 8. ОСНОВНАЯ ФУНКЦИЯ ИЗВЛЕЧЕНИЯ
// ============================================================

async function extractFromPdf(pdfBuffer) {
    console.log('🔍 Извлечение текста из PDF...');
    const { text, extractedBy, ocrUsed } = await extractTextFromPDF(pdfBuffer);
    
    console.log(`📝 Извлечено ${text.length} символов (${extractedBy})`);
    
    // Определяем культуру и цель
    const detectedCrop = detectCrop(text);
    const detectedPurpose = detectPurpose(text);
    const cropData = CROP_REQUIREMENTS[detectedCrop] || CROP_REQUIREMENTS.wheat;
    
    console.log(`🌾 Культура: ${cropData.name} (${detectedCrop})`);
    console.log(`🎯 Цель: ${detectedPurpose === 'food' ? 'Пищевые' : 'Кормовые'}`);
    
    // Парсим все значения из текста
    const parsedParams = parseTableData(text);
    console.log(`📊 Распознано ${parsedParams.length} параметров`);
    
    // Проверяем обязательные показатели
    const requiredCheck = checkRequiredIndicators(parsedParams, detectedCrop, detectedPurpose);
    console.log(`📋 Обязательных: ${requiredCheck.foundCount}/${requiredCheck.total}, отсутствует: ${requiredCheck.missingCount}`);
    
    // Проверяем каждый параметр на соответствие нормативу
    const checkedParams = parsedParams.map(param => {
        const limitCheck = checkValueAgainstLimit(
            param.name, 
            param.value, 
            detectedPurpose,
            param.isLessThan || false
        );
        return {
            ...param,
            limitCheck: limitCheck
        };
    });
    
    // Проверяем погрешность
    const uncertaintyCheck = checkUncertainty(parsedParams);
    
    // Находим превышения
    const limitViolations = checkedParams.filter(p => 
        p.limitCheck && p.limitCheck.status === 'exceeded'
    ).map(p => ({
        parameter: p.name,
        value: p.value,
        unit: p.unit,
        limit: p.limitCheck.limit,
        deviation: p.limitCheck.deviation,
        message: p.limitCheck.message
    }));
    
    // Извлекаем номер протокола и дату
    let protocolNumber = '';
    const protocolMatch = text.match(/протокол\s+испытаний\s+[№#]?\s*([^\s\n]+)/i);
    if (protocolMatch && protocolMatch[1]) protocolNumber = protocolMatch[1];
    
    let protocolDate = '';
    const dateMatch = text.match(/\b(\d{2}\.\d{2}\.\d{4})\b/);
    if (dateMatch && dateMatch[1]) protocolDate = dateMatch[1];
    
    // Определяем общий статус
    let status = 'passed';
    if (limitViolations.length > 0) {
        status = 'failed';
    } else if (requiredCheck.missingCount > 0 || uncertaintyCheck.hasViolations) {
        status = 'warning';
    }
    
    // Подготавливаем результаты
    const result = {
        protocolNumber: protocolNumber,
        protocolDate: protocolDate,
        detectedCrop: detectedCrop,
        detectedPurpose: detectedPurpose,
        foundParameters: parsedParams.map(p => p.name),
        missingRequired: requiredCheck.missing,
        totalRequired: requiredCheck.total,
        foundRequired: requiredCheck.foundCount,
        parsedValues: checkedParams,
        limitViolations: limitViolations,
        uncertaintyCheck: uncertaintyCheck,
        status: status,
        extractionMethod: extractedBy,
        ocrUsed: ocrUsed,
        textPreview: text.substring(0, 3000)
    };
    
    console.log(`📊 Итог: ${parsedParams.length} параметров, ${limitViolations.length} превышений, статус: ${status}`);
    
    return result;
}

// ============================================================
// 9. БАЗА ДАННЫХ
// ============================================================

async function initDb() {
    try {
        await pool.query(`
            CREATE TABLE IF NOT EXISTS laboratories (
                accred_number TEXT PRIMARY KEY,
                full_name TEXT,
                created_at TIMESTAMP DEFAULT NOW()
            )
        `);
        
        await pool.query(`
            CREATE TABLE IF NOT EXISTS pdf_files (
                id SERIAL PRIMARY KEY,
                accred_number TEXT REFERENCES laboratories(accred_number) ON DELETE CASCADE,
                original_name TEXT,
                type TEXT,
                uploaded TIMESTAMP,
                size INTEGER,
                text_preview TEXT,
                found_parameters TEXT[],
                missing_required TEXT[],
                total_required INTEGER,
                found_required INTEGER,
                parsed_values JSONB,
                limit_violations JSONB,
                uncertainty_check JSONB,
                protocol_number TEXT,
                protocol_date TEXT,
                detected_crop TEXT,
                detected_purpose TEXT,
                status TEXT,
                pdf_data BYTEA,
                ocr_used BOOLEAN DEFAULT FALSE
            )
        `);
        
        await pool.query(`
            CREATE TABLE IF NOT EXISTS app_settings (
                key TEXT PRIMARY KEY,
                value JSONB,
                updated_at TIMESTAMP DEFAULT NOW()
            )
        `);
        
        console.log('✅ База данных готова');
    } catch (err) {
        console.error('❌ Ошибка БД:', err.message);
        throw err;
    }
}

async function getIndicators() {
    const result = await pool.query("SELECT value FROM app_settings WHERE key = 'indicators'");
    if (result.rows.length > 0) return result.rows[0].value;
    
    const defaults = { tr15: DEFAULT_TR15_INDICATORS, custom: [] };
    await pool.query("INSERT INTO app_settings (key, value) VALUES ('indicators', $1) ON CONFLICT (key) DO NOTHING", [JSON.stringify(defaults)]);
    return defaults;
}

async function getStandards() {
    const result = await pool.query("SELECT value FROM app_settings WHERE key = 'standards'");
    if (result.rows.length > 0) return result.rows[0].value;
    
    const defaults = { list: DEFAULT_STANDARDS, active: true };
    await pool.query("INSERT INTO app_settings (key, value) VALUES ('standards', $1) ON CONFLICT (key) DO NOTHING", [JSON.stringify(defaults)]);
    return defaults;
}

// ============================================================
// 10. API МАРШРУТЫ
// ============================================================

app.get('/api/status', async (req, res) => {
    res.json({
        status: 'ok',
        ai_enabled: aiEnabled,
        version: '3.1.0',
        features: ['crop_detection', 'table_parsing', 'limit_checking', 'uncertainty_check', 'ocr_support'],
        crops: Object.keys(CROP_REQUIREMENTS)
    });
});

app.get('/api/labs', async (req, res) => {
    try {
        const labsResult = await pool.query(`
            SELECT l.*, COALESCE(json_agg(json_build_object(
                'id', p.id, 'originalName', p.original_name, 'type', p.type,
                'uploaded', p.uploaded, 'size', p.size,
                'protocolNumber', p.protocol_number, 'protocolDate', p.protocol_date,
                'foundParameters', p.found_parameters,
                'missingRequired', p.missing_required,
                'totalRequired', p.total_required,
                'foundRequired', p.found_required,
                'parsedValues', p.parsed_values,
                'limitViolations', p.limit_violations,
                'uncertaintyCheck', p.uncertainty_check,
                'detectedCrop', p.detected_crop,
                'detectedPurpose', p.detected_purpose,
                'status', p.status,
                'ocrUsed', p.ocr_used
            )) FILTER (WHERE p.id IS NOT NULL), '[]') as pdfs
            FROM laboratories l
            LEFT JOIN pdf_files p ON l.accred_number = p.accred_number
            GROUP BY l.accred_number ORDER BY l.created_at DESC
        `);
        
        res.json(labsResult.rows.map(row => ({
            accredNumber: row.accred_number,
            fullName: row.full_name,
            pdfs: row.pdfs || []
        })));
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.post('/api/upload-pdf', upload.single('pdf'), async (req, res) => {
    const { accredNumber, labFullName, pdfType } = req.body;
    if (!accredNumber || !req.file) return res.status(400).json({ error: 'Номер аккредитации и PDF обязательны' });
    
    try {
        const extracted = await extractFromPdf(req.file.buffer);
        
        await pool.query(
            `INSERT INTO laboratories (accred_number, full_name) VALUES ($1, $2) ON CONFLICT (accred_number) DO UPDATE SET full_name = EXCLUDED.full_name`,
            [accredNumber, labFullName || accredNumber]
        );
        
        const columns = [
            'accred_number', 'original_name', 'type', 'uploaded', 'size', 'text_preview',
            'found_parameters', 'missing_required', 'total_required', 'found_required',
            'parsed_values', 'limit_violations', 'uncertainty_check',
            'protocol_number', 'protocol_date', 'detected_crop', 'detected_purpose',
            'status', 'pdf_data', 'ocr_used'
        ];
        
        const values = [
            accredNumber, req.file.originalname, pdfType, new Date().toISOString(), req.file.size,
            extracted.textPreview,
            extracted.foundParameters, extracted.missingRequired, extracted.totalRequired, extracted.foundRequired,
            JSON.stringify(extracted.parsedValues || []),
            JSON.stringify(extracted.limitViolations || []),
            JSON.stringify(extracted.uncertaintyCheck || {}),
            extracted.protocolNumber || null,
            extracted.protocolDate || null,
            extracted.detectedCrop, extracted.detectedPurpose,
            extracted.status || 'warning',
            req.file.buffer,
            extracted.ocrUsed || false
        ];
        
        const placeholders = values.map((_, i) => `$${i + 1}`).join(', ');
        const query = `INSERT INTO pdf_files (${columns.join(', ')}) VALUES (${placeholders}) RETURNING id`;
        
        const result = await pool.query(query, values);
        
        res.json({ 
            success: true, 
            fileId: result.rows[0].id,
            fileInfo: {
                foundParameters: extracted.foundParameters.length,
                totalRequired: extracted.totalRequired,
                foundRequired: extracted.foundRequired,
                missingRequired: extracted.missingRequired.length,
                limitViolations: extracted.limitViolations.length,
                status: extracted.status,
                protocolNumber: extracted.protocolNumber,
                protocolDate: extracted.protocolDate,
                detectedCrop: extracted.detectedCrop,
                detectedPurpose: extracted.detectedPurpose,
                extractionMethod: extracted.extractionMethod,
                ocrUsed: extracted.ocrUsed
            }
        });
    } catch (err) {
        console.error('❌ Ошибка:', err);
        res.status(500).json({ error: err.message });
    }
});

app.get('/api/indicators', async (req, res) => {
    try { res.json(await getIndicators()); } catch (err) { res.status(500).json({ error: err.message }); }
});

app.post('/api/indicators', async (req, res) => {
    try {
        await pool.query("INSERT INTO app_settings (key, value, updated_at) VALUES ('indicators', $1, NOW()) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()", [JSON.stringify(req.body)]);
        res.json({ success: true });
    } catch (err) { res.status(500).json({ error: err.message }); }
});

app.get('/api/standards', async (req, res) => {
    try { res.json(await getStandards()); } catch (err) { res.status(500).json({ error: err.message }); }
});

app.post('/api/standards', async (req, res) => {
    try {
        await pool.query("INSERT INTO app_settings (key, value, updated_at) VALUES ('standards', $1, NOW()) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()", [JSON.stringify(req.body)]);
        res.json({ success: true });
    } catch (err) { res.status(500).json({ error: err.message }); }
});

app.get('/api/crops', async (req, res) => {
    try {
        const crops = Object.keys(CROP_REQUIREMENTS).map(key => ({
            id: key,
            name: CROP_REQUIREMENTS[key].name,
            food_required: CROP_REQUIREMENTS[key].food.required,
            feed_required: CROP_REQUIREMENTS[key].feed.required
        }));
        res.json({ crops });
    } catch (err) { res.status(500).json({ error: err.message }); }
});

app.delete('/api/labs/:accredNumber/pdf/:pdfId', async (req, res) => {
    try {
        await pool.query(`DELETE FROM pdf_files WHERE id = $1`, [parseInt(req.params.pdfId)]);
        res.json({ success: true });
    } catch (err) { res.status(500).json({ error: err.message }); }
});

app.delete('/api/labs/:accredNumber', async (req, res) => {
    try {
        await pool.query(`DELETE FROM laboratories WHERE accred_number = $1`, [decodeURIComponent(req.params.accredNumber)]);
        res.json({ success: true });
    } catch (err) { res.status(500).json({ error: err.message }); }
});

app.get('/', (req, res) => { res.sendFile(path.join(__dirname, 'public', 'index.html')); });

// ============================================================
// 11. ЗАПУСК
// ============================================================

async function startServer() {
    try {
        await initDb();
        app.listen(PORT, '0.0.0.0', () => {
            console.log(`🚀 Сервер запущен на порту ${PORT}`);
            console.log(`🤖 OpenRouter: ${aiEnabled ? '✅ Включен' : '❌ Отключен'}`);
            console.log(`🌾 Культур в базе: ${Object.keys(CROP_REQUIREMENTS).length}`);
            console.log(`📊 Версия 3.1.0 — улучшенный парсинг таблиц`);
        });
    } catch (err) {
        console.error('❌ Ошибка:', err.message);
        process.exit(1);
    }
}

startServer();