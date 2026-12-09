<h1 align="center">🧩 GAN SDK</h1>
<p align="center">Независимый TypeScript SDK для устройств GAN</p>
<p align="center">
  <img alt="TypeScript" src="https://img.shields.io/badge/TypeScript-strict-3178C6?logo=typescript&logoColor=white">
  <img alt="Bluetooth LE" src="https://img.shields.io/badge/Bluetooth-LE-0082FC?logo=bluetooth&logoColor=white">
  <img alt="ESM" src="https://img.shields.io/badge/Module-ESM-F7DF1E">
</p>

---

## 📖 О проекте

**GAN SDK** подключает умные кубики GAN к браузерным и Node.js-приложениям. Один класс `GanCube` работает с 2×2 и 3×3: получает состояние, повороты, ориентацию и заряд, следит за соединением и восстанавливает его после обрыва.

Протокол и BLE-транспорт передаются объектами. Приложению не нужно разбирать пакеты, управлять AES или поддерживать отдельный класс на каждую коммерческую модель. В основе проекта — экосистема GAN: кубики, роботы и таймеры; экспортируемый API этого пакета сосредоточен на кубиках.

Проект независимый и не связан с производителем GAN.

## ⚡ Возможности

| Возможность          | Поведение                                                                               |
| -------------------- | --------------------------------------------------------------------------------------- |
| **Четыре поколения** | Gen1, Gen2, Gen3, Gen4; отдельные ключи и уголковое состояние GAN251                    |
| **2×2 и 3×3**        | 24 или 54 наклейки в порядке URFDLB, проверка физической допустимости состояния         |
| **Повороты**         | Состояние обновлено до `onMove`; дубликаты отбрасываются, пропуски проверяются          |
| **Ориентация**       | Нормализованные кватернионы на устройствах, передающих гироскоп                         |
| **Восстановление**   | До пяти попыток реконнекта, ограниченные ожидания, защита от ответов старого сеанса     |
| **Заряд**            | Чтение при подключении и после реконнекта; далее раз в 60 секунд без наложения запросов |
| **Сброс состояния**  | Аппаратная команда и повторная проверка собранного состояния                            |
| **Транспорты**       | Web Bluetooth, promisified Noble в Node.js, собственный адаптер через `BleTransport`    |

---

## 🎯 Устройства и протоколы

Поколение определяется по **GATT-сервису и корректно расшифрованному состоянию**, а не только по имени Bluetooth. Разные ревизии одной модели могут требовать разного драйвера. Обозначения Gen1–Gen4 в этом проекте относятся к общеупотребимой классификации BLE-протоколов; это не номера прошивок.

**✅ Аппаратно изучен протокол** — есть ранее проведённая аппаратная проверка устройства. **🧪 Экспериментально** — конкретную модель ещё нужно подтвердить на оборудовании. Эти отметки отделены от автоматических тестов текущей TypeScript-реализации.

<details>
<summary><b>🧊 Кубики — 19 моделей и семейств</b></summary>

| Устройство              | Формат  | Выбор драйвера / подтверждение                 | Проверка протокола      |
| ----------------------- | ------- | ---------------------------------------------- | ----------------------- |
| GAN356 i                | 3×3     | Gen1; точное поколение проверять по GATT       | 🧪 Экспериментально     |
| GAN356 i2               | 3×3     | По GATT                                        | 🧪 Экспериментально     |
| GAN356 i Play           | 3×3     | По GATT                                        | 🧪 Экспериментально     |
| GAN356 i Play 2         | 3×3     | По GATT                                        | 🧪 Экспериментально     |
| GAN356 i3, включая V2   | 3×3     | Gen2 для известных ревизий                     | 🧪 Экспериментально     |
| GAN356 i Carry          | 3×3     | Gen2                                           | 🧪 Экспериментально     |
| GAN356 i Carry S        | 3×3     | Gen2                                           | 🧪 Экспериментально     |
| GAN356 i Carry 2        | 3×3     | Gen3                                           | 🧪 Экспериментально     |
| GAN356 i Carry E        | 3×3     | По GATT                                        | 🧪 Экспериментально     |
| GAN i Carry 4           | 3×3     | По GATT                                        | 🧪 Экспериментально     |
| GAN i4, Leap / Maglev   | 3×3     | Gen4; есть публичная BLE-запись                | 🧪 Экспериментально     |
| GAN Mini ui FreePlay    | 3×3     | Gen2                                           | 🧪 Экспериментально     |
| GAN12 ui                | 3×3     | Gen2; есть публичная BLE-запись                | 🧪 Экспериментально     |
| GAN12 ui FreePlay       | 3×3     | Gen2                                           | 🧪 Экспериментально     |
| GAN12 ui Maglev         | 3×3     | Gen4                                           | 🧪 Экспериментально     |
| GAN12 ui SP             | 3×3     | По GATT                                        | 🧪 Экспериментально     |
| GAN14 ui FreePlay¹      | 3×3     | Gen4 указан в стороннем драйвере               | 🧪 Экспериментально     |
| **GAN16 ui Maglev MAX** | **3×3** | **Gen4; запись firmware 2.4**                  | **✅ Аппаратно изучен** |
| **GAN251 ui**           | **2×2** | **Gen4, отдельные key/IV, TX `fff5` / `fff7`** | **✅ Аппаратно изучен** |

¹ Название GAN14 ui FreePlay встречается в списке устройств первичного открытого драйвера. Коммерческая доступность отдельной модели не подтверждена; это не основание принудительно выбирать протокол по имени.

Для неизвестной ревизии определяйте поколение по GATT и проверяйте расшифрованное состояние. Наличие модели в перечне не заменяет её аппаратную проверку.

</details>

<details>
<summary><b>🤖 Роботы и ⏱️ таймеры экосистемы GAN</b></summary>

Эта таблица сохраняет результаты исследования устройств экосистемы. Она не добавляет классы или точки входа в API кубиков.

| Устройство               | Категория  | Проверка протокола      |
| ------------------------ | ---------- | ----------------------- |
| GAN Robot, V1            | Робот      | 🧪 Экспериментально     |
| **GAN Robot V2, Arthur** | **Робот**  | **✅ Аппаратно изучен** |
| **GAN Smart Timer**      | **Таймер** | **✅ Аппаратно изучен** |
| **GAN Halo Smart Timer** | **Таймер** | **✅ Аппаратно изучен** |

</details>

<details>
<summary><b>🔎 Особенности поколений и границы точности</b></summary>

- **Gen1** получает данные опросом характеристик; при чтении состояния проверяет, что между снимками не произошло поворота. Подтверждённой команды аппаратного сброса для этого семейства нет: `resetState()` отклоняет promise с понятной ошибкой.
- **Gen2** восстанавливает до семи последних поворотов, если счётчики и временные интервалы позволяют установить их достоверно.
- **Gen3 / Gen4** содержат счётчики и время устройства. История без времени не превращается в выдуманные события: SDK теряет готовность, перечитывает состояние и сообщает переход через `reconnecting`.
- **Gen4** проверяет CRC и разбирает все события TLV-пакета, включая несколько поворотов в одном уведомлении.
- **GAN251** имеет только углы. Его логические ходы нельзя всегда однозначно отождествить с физической гранью из противоположной пары. SDK не заявляет, что способен восстановить отсутствующее измерение.
- На устройстве без передаваемых данных гироскопа `onGyroscope` не вызывается. Калибровка модели выполняется в приложении.
- При обрыве потока приложение должно считать запись сборки прерванной до восстановления готовности. Возврат `connected` означает достоверное текущее состояние, а не восстановление всех потерянных времён.

Подробности GATT, форматов и происхождения проверочных записей: [протоколы и подтверждения](docs/protocols.md).

</details>

---

## 🚀 Быстрый старт

<details>
<summary><b>📦 Собрать и подключить пакет</b></summary>

Требуется Node.js 22 или новее.

```bash
git clone https://github.com/vo0ov/gan-sdk-ts.git
cd gan-sdk-ts
npm ci
npm run build
npm pack
```

Установка собранного архива в приложение:

```bash
npm install /путь/к/gan-sdk-0.0.0.tgz
```

| Точка входа              | Экспорты                                                                 |
| ------------------------ | ------------------------------------------------------------------------ |
| `gan-sdk`                | `GanCube`, протоколы кубиков и общие типы                                |
| `gan-sdk/cube`           | `GanCube`, `GanGen1Protocol`–`GanGen4Protocol`, типы кубиков и протокола |
| `gan-sdk/transport`      | Типы `BleTransport`, `Unsubscribe`                                       |
| `gan-sdk/transport/web`  | `WebBleTransport` и структурные типы Web Bluetooth                       |
| `gan-sdk/transport/node` | `NodeBleTransport`, `NodeBlePeripheral`, `NodeBleCharacteristic`         |

Node-адаптер импортируется явно; браузерная точка входа не загружает `node:buffer` или нативный BLE backend.

</details>

<details>
<summary><b>🔗 Подключить кубик в браузере</b></summary>

Запрос устройства должен происходить из обработчика нажатия пользователя. Пример для Gen4 3×3:

```ts
import { GanCube, GanGen4Protocol } from 'gan-sdk/cube';
import { WebBleTransport } from 'gan-sdk/transport/web';

async function connectCube(mac: string) {
    const device = await navigator.bluetooth.requestDevice({
        filters: [{ namePrefix: 'GAN' }],
        optionalServices: ['00000010-0000-fff7-fff6-fff5fff4fff0'],
    });

    const cube = new GanCube(new WebBleTransport(device), new GanGen4Protocol('3x3', mac));

    cube.onMove(({ move, timestamp }) => {
        console.log(move, timestamp, cube.state);
    });
    cube.onGyroscope((rotation) => console.log(rotation));
    cube.onBatteryChange((battery) => console.log(battery));
    cube.onConnectionChange((connectionState) => {
        console.log(connectionState, cube.state);
    });

    await cube.connect();
    return cube;
}
```

MAC вида `AA:BB:CC:DD:EE:FF` нужен для ключа Gen2–Gen4. Значение `BluetoothDevice.id` не является MAC. Gen1 получает материал ключа из Device Information и не принимает MAC.

Для GAN251 используется `new GanGen4Protocol('2x2', mac)`. Gen2 и Gen3 принимают `('3x3', mac)`, Gen1 — `new GanGen1Protocol()` или `new GanGen1Protocol('3x3')`.

Web Bluetooth требует поддерживаемый браузер и безопасный контекст: HTTPS или localhost.

</details>

<details>
<summary><b>🟢 Подключение в Node.js</b></summary>

Передайте `NodeBleTransport` выбранный peripheral совместимого promisified Noble backend, например `@stoprocent/noble`. Поиск и выбор устройства принадлежат приложению; нативный BLE backend устанавливается отдельно для целевой ОС.

```ts
import { GanCube, GanGen4Protocol } from 'gan-sdk';
import { NodeBleTransport } from 'gan-sdk/transport/node';
import type { NodeBlePeripheral } from 'gan-sdk/transport/node';

async function attachCube(peripheral: NodeBlePeripheral, mac: string) {
    const cube = new GanCube(new NodeBleTransport(peripheral), new GanGen4Protocol('3x3', mac));
    await cube.connect();
    return cube;
}
```

Адаптер использует `connectAsync`, `disconnectAsync`, `discoverSomeServicesAndCharacteristicsAsync`, `readAsync`, `writeAsync`, `subscribeAsync` и `unsubscribeAsync`. Ответы чтения не дублируются как уведомления.

</details>

---

## 🧩 Публичный API

<details>
<summary><b>GanCube — свойства, методы и события</b></summary>

```ts
type ConnectionState = 'disconnected' | 'connecting' | 'connected' | 'reconnecting';

type Puzzle = '2x2' | '3x3';
type Unsubscribe = () => void;

interface CubeState<P extends Puzzle> {
    readonly puzzle: P;
    readonly facelets: string;
}

interface CubeMove {
    readonly move: Move;
    readonly timestamp: number;
}

interface Quaternion {
    readonly x: number;
    readonly y: number;
    readonly z: number;
    readonly w: number;
}
```

| Свойство          | Значение                                                  |
| ----------------- | --------------------------------------------------------- |
| `puzzle`          | `'2x2'` или `'3x3'`, определяется объектом протокола      |
| `connectionState` | Текущая готовность соединения                             |
| `state`           | Проверенное состояние или `null`, если оно ещё неизвестно |
| `battery`         | Целое число 0–100 или `null`                              |

| Метод                                       | Назначение                                                              |
| ------------------------------------------- | ----------------------------------------------------------------------- |
| `connect(): Promise<void>`                  | Открыть BLE, инициализировать протокол и получить достоверное состояние |
| `disconnect(): Promise<void>`               | Остановить восстановление, освободить подписки и отключить транспорт    |
| `resetState(): Promise<void>`               | Сбросить аппаратное состояние и подтвердить результат свежим чтением    |
| `onMove(callback): Unsubscribe`             | Получить поворот; `cube.state` уже соответствует ему                    |
| `onGyroscope(callback): Unsubscribe`        | Получить нормализованный кватернион                                     |
| `onConnectionChange(callback): Unsubscribe` | Получить новое состояние соединения                                     |
| `onBatteryChange(callback): Unsubscribe`    | Получить изменившийся процент заряда или `null`                         |

`Move` — одна из граней `U R F D L B`, с необязательным суффиксом `'` или `2`. Подписки сохраняются при реконнекте. Функцию отписки можно вызывать повторно. Исключение пользовательского обработчика не останавливает остальных подписчиков.

Модель, имя устройства и MAC приложение хранит самостоятельно. В `GanCube` нет второго способа читать состояние, отдельного метода запроса батареи или ручного `reconnect()`.

</details>

<details>
<summary><b>🔄 Готовность, время событий и сброс</b></summary>

Конструктор ничего не подключает. До `connect()` состояние и батарея равны `null`. `connected` появляется после получения проверенного состояния. При потере достоверности `state` очищается, соединение переходит в `reconnecting`; после восстановления приложение перечитывает свойства.

При незапланированном отключении выполняется не более пяти попыток восстановления с задержками 0, 250, 500, 1000 и 2000 мс и ограниченными ожиданиями операций. Нового диалога Bluetooth-разрешений SDK не открывает. Ручной `disconnect()` отменяет восстановление. Поздние ответы не могут изменить новый сеанс.

`timestamp` измеряется в миллисекундах на монотонной шкале приложения. Начало шкалы привязывается к получению данных, доступные интервалы часов кубика сохраняются; это не UTC и не обещание известного времени для потерянной истории. После потери готовности приложение начинает новый участок записи.

Для сброса сначала **физически соберите кубик**, затем вызовите `await cube.resetState()`. Команда не вращает грани. Успех означает, что устройство подтвердило собранное состояние свежим снимком. При отказе, неподдерживаемой команде или движении во время сброса promise отклоняется.

Для Gen4 поддерживаются однобайтовое подтверждение D2 (GAN16 ui v2.4) и прежний 32-битный результат: значение 1 означает успех. У 3×3 после сброса восстанавливается precision 3, затем запрашивается свежий снимок ED. Если после завершённой записи подтверждение D2 не поступило за одну секунду, SDK проверяет фактическое состояние без повторной отправки сброса. Для GAN251 команда precision не отправляется.

</details>

<details>
<summary><b>🔌 Контракт транспорта и протокола</b></summary>

```ts
interface BleTransport {
    connect(): Promise<void>;
    disconnect(): Promise<void>;
    read(service: string, characteristic: string): Promise<Uint8Array>;
    write(
        service: string,
        characteristic: string,
        data: Uint8Array,
        withResponse: boolean,
    ): Promise<void>;
    subscribe(
        service: string,
        characteristic: string,
        callback: (data: Uint8Array) => void,
    ): Promise<Unsubscribe>;
    onDisconnect(callback: () => void): Unsubscribe;
}
```

Транспорт сериализует нативные операции, сохраняет границы буферов и освобождает GATT-ресурсы. При известных свойствах характеристики `withResponse: true` требует подтверждаемой записи; `false` предпочитает запись без ответа, но допускает подтверждаемую, если доступна только она. Режим выбирается до единственной отправки команды. Он не знает о кубиках и не запускает реконнект самостоятельно. Отсутствующая характеристика обозначается ошибкой с именем `NotFoundError`; произвольный сбой записи не трактуется как отсутствие характеристики.

Объект `GanProtocol<P>` предоставляет `puzzle`, `initialize(transport, emit)`, `dispose()`, `readState()`, `readBattery()` и `resetState()`. Протокол декодирует, проверяет и упорядочивает данные; `GanCube` управляет жизненным циклом. Каждый экземпляр имеет собственные буферы и состояние.

</details>

---

## 🏛️ Архитектура

<details>
<summary><b>Слои SDK</b></summary>

```mermaid
flowchart TD
  A["Приложение"] --> B["GanCube"]
  B --> C["GanProtocol"]
  C --> D["Gen1 · Gen2 · Gen3 · Gen4"]
  D --> E["BleTransport"]
  E --> F["Web Bluetooth"]
  E --> G["Node / Noble"]
  E --> H["Свой адаптер"]
```

Состояние и проверка физической допустимости находятся в `src/cube/state/`. Криптография, CRC, очереди, сигналы и ожидания — в `src/internal/`. SDK не зависит от библиотек визуализации, решателя или хранилища.

</details>

<details>
<summary><b>Структура репозитория</b></summary>

| Каталог / файл             | Назначение                                     |
| -------------------------- | ---------------------------------------------- |
| `src/cube/`                | Публичный класс, типы, протоколы и состояние   |
| `src/transport/`           | Контракт и адаптеры Web / Node                 |
| `src/internal/`            | Внутренние механизмы без публичного API        |
| `tests/`                   | Математика, протоколы, соединения и транспорты |
| `tests/fixtures/`          | Проверочные пакеты с происхождением            |
| `docs/protocols.md`        | Источники и особенности протоколов             |
| `.github/workflows/ci.yml` | Проверки, покрытие, сборка и артефакты         |
| `AGENTS.md`                | Правила развития проекта                       |

</details>

## 🛠️ Разработка и качество

<details>
<summary><b>Проверки и покрытие</b></summary>

```bash
npm ci
npm run check
npm run check:tests
npm run format:check
npm run test:coverage
npm run build
npm pack --dry-run
```

Порог покрытия — **100% строк, инструкций, функций и ветвей** всех TypeScript-файлов SDK. Конфигурация включает целиком `src/**/*.ts`; production-файлы и неудобные ветви не исключаются.

Тесты разделяют уровни доказательств: независимую математику наклеек, синтетические ошибочные пакеты, опубликованные настоящие BLE-записи, управляемые сбои GATT и сценарии восстановления соединения. Автоматическое покрытие не заменяет проверку каждой модели на физическом устройстве.

CI выполняет проверки SDK на Node.js 22 и 24, сохраняет отчёты покрытия и npm-архив. `release.yml` запускает те же проверки вручную и не публикует пакет.

</details>

<details>
<summary><b>📚 Источники и благодарности</b></summary>

- [Andy Fedotov — gan-web-bluetooth](https://github.com/afedotov/gan-web-bluetooth): открытые протоколы Gen2–Gen4.
- [Pau Oliva — smartcube-web-bluetooth](https://github.com/poliva/smartcube-web-bluetooth): Gen1, GAN251 и опубликованные записи BLE.
- [Thomas Lekieffre — gan2x2ui](https://github.com/thomaslekieffre/gan2x2ui): исследование GAN251.
- [noble-ciphers](https://github.com/paulmillr/noble-ciphers): криптографические примитивы AES.
- [GAN — каталог](https://www.gancube.com/collections/gan-smart-speeding-cube) и [руководства](https://www.gancube.com/pages/user-manual).
- [Web Bluetooth](https://developer.chrome.com/docs/capabilities/bluetooth) и [Noble](https://github.com/stoprocent/noble): контракты платформенных адаптеров.

Заимствованные материалы сохраняют исходные MIT-уведомления: [уведомления о сторонних материалах](docs/third-party-notices.md).

</details>
