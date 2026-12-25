package com.zsystems.pos;

import android.bluetooth.BluetoothAdapter;
import android.bluetooth.BluetoothDevice;
import android.bluetooth.BluetoothGatt;
import android.bluetooth.BluetoothGattCallback;
import android.bluetooth.BluetoothGattCharacteristic;
import android.bluetooth.BluetoothGattService;
import android.bluetooth.BluetoothManager;
import android.bluetooth.BluetoothProfile;
import android.bluetooth.BluetoothSocket;
import android.bluetooth.le.BluetoothLeScanner;
import android.bluetooth.le.ScanCallback;
import android.bluetooth.le.ScanResult;
import android.content.Context;
import android.graphics.Bitmap;
import android.graphics.Canvas;
import android.graphics.Color;
import android.graphics.Paint;
import android.os.Handler;
import android.os.Looper;
import android.text.Layout;
import android.text.StaticLayout;
import android.text.TextDirectionHeuristics;
import android.text.TextPaint;
import android.util.Base64;
import android.webkit.JavascriptInterface;
import android.webkit.WebView;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.OutputStream;
import java.nio.charset.Charset;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.List;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;

/**
 * Native Bluetooth printer bridge & shell metadata for the dedicated Van Rep APK.
 *
 * INV-VANREP-PRINTER-BRIDGE-1: Web Bluetooth (navigator.bluetooth) does NOT
 * exist inside an Android WebView, so the rep portal cannot print from the
 * APK through the web path. This JavascriptInterface ("VanPrinter") is the
 * only print path inside the app; the web code calls it when present and
 * falls back to Web Bluetooth only in a real browser.
 *
 * Two transports:
 *  - "classic": Bluetooth Classic SPP (RFCOMM, UUID 00001101-...). Most
 *    portable 80mm thermal printers speak SPP.
 *  - "ble": BLE GATT write to the printer service (0x18F0 / vendor UUIDs).
 * "auto" tries Classic SPP first, then BLE.
 *
 * Two Arabic methods:
 *  - "raster": receipt lines are drawn with Android's RTL text shaper
 *    (TextDirectionHeuristics.RTL) into a 1-bit bitmap and sent as GS v 0
 *    raster data. Works on any ESC/POS thermal printer offline.
 *  - "codepage": lines encoded windows-1256 with ESC t 22 codepage select.
 *
 * All methods return a JSON string {ok, ...} / {ok:false, error} and never
 * throw across the JS bridge.
 */
public class VanPrinterBridge {

    private static final UUID SPP_UUID =
            UUID.fromString("00001101-0000-1000-8000-00805F9B34FB");

    private static final List<UUID> PRINTER_SERVICE_UUIDS = Arrays.asList(
            UUID.fromString("000018f0-0000-1000-8000-00805f9b34fb"),
            UUID.fromString("e7810a71-73ae-499d-8c15-faa9aef0c3f2"),
            UUID.fromString("49535343-fe7d-4ae5-8fa9-9fafd205e455")
    );

    private static final int BLE_CONNECT_TIMEOUT_MS = 12000;
    private static final int BLE_MAX_CHUNK = 180;
    private static final int BLE_DEFAULT_CHUNK = 20;
    private static final int BLE_NO_RESPONSE_PACING_MS = 4;
    private static final int BLE_WRITE_CALLBACK_TIMEOUT_MS = 250;
    // Rocket Print: 4KB RFCOMM writes with single trailing flush instead of
    // 150+ 512-byte flushes.
    private static final int SPP_CHUNK = 4096;

    private final Context context;
    private final WebView webView;
    private final boolean vanRepOnly;
    private final Runnable retryLoadAction;
    private final Handler mainHandler = new Handler(Looper.getMainLooper());

    private BluetoothSocket sppSocket;
    private OutputStream sppOut;
    private BluetoothGatt bleGatt;
    private BluetoothGattCharacteristic bleWriteChar;
    private int bleChunkSize = BLE_DEFAULT_CHUNK;
    private String connectedAddress;
    private String connectedTransport;
    private String connectedName;
    private String lastKnownAddress;
    private String lastKnownTransport;
    // Remember which RFCOMM strategy (0=secure, 1=insecure, 2=channel1) succeeded
    // last so wake-from-sleep reconnect skips the 3-4s failed strategy timeout.
    private int lastWinningSppStrategy = 1;
    private volatile CountDownLatch bleWriteLatch;
    private String lastError = "";

    private BluetoothLeScanner bleScanner;
    private ScanCallback bleScanCallback;
    private final List<JSONObject> bleScanResults = new CopyOnWriteArrayList<>();

    public VanPrinterBridge(Context context, WebView webView, boolean vanRepOnly, Runnable retryLoadAction) {
        this.context = context.getApplicationContext();
        this.webView = webView;
        this.vanRepOnly = vanRepOnly;
        this.retryLoadAction = retryLoadAction;
    }

    // -------------------------------------------------------- shell metadata

    /**
     * INV-VANREP-SHELL-1: unforgeable native shell signal read by van-rep-shell.ts.
     * Guarantees the rep portal lock remains active even if WebView storage is cleared.
     */
    @JavascriptInterface
    public boolean isVanRepOnly() {
        return vanRepOnly;
    }

    /** Called by the offline first-launch recovery screen's retry button. */
    @JavascriptInterface
    public void retryLoad() {
        if (retryLoadAction != null) {
            mainHandler.post(retryLoadAction);
        }
    }

    // ---------------------------------------------------------------- status

    @JavascriptInterface
    public String getStatus() {
        try {
            JSONObject o = new JSONObject();
            o.put("ok", true);
            o.put("available", true);
            o.put("connected", isConnected());
            o.put("transport", connectedTransport == null ? JSONObject.NULL : connectedTransport);
            o.put("address", connectedAddress == null ? JSONObject.NULL : connectedAddress);
            o.put("name", connectedName == null ? JSONObject.NULL : connectedName);
            o.put("lastError", lastError);
            return o.toString();
        } catch (Exception e) {
            return errorJson(e);
        }
    }

    @JavascriptInterface
    public String getLastError() {
        return lastError == null ? "" : lastError;
    }

    private boolean isConnected() {
        if (sppSocket != null && sppSocket.isConnected()) return true;
        return bleGatt != null && bleWriteChar != null;
    }

    // ------------------------------------------------------------- discovery

    @JavascriptInterface
    public String listBondedPrinters() {
        try {
            JSONArray arr = new JSONArray();
            BluetoothAdapter adapter = getBluetoothAdapter();
            if (adapter == null) return errorJson("no-bluetooth-adapter");
            Set<BluetoothDevice> bonded = adapter.getBondedDevices();
            if (bonded != null) {
                for (BluetoothDevice d : bonded) {
                    JSONObject o = new JSONObject();
                    String safeName = null;
                    try {
                        safeName = d.getName();
                    } catch (SecurityException ignored) {
                    }
                    o.put("name", safeName == null || safeName.isEmpty() ? d.getAddress() : safeName);
                    o.put("address", d.getAddress());
                    o.put("transport", "classic");
                    arr.put(o);
                }
            }
            JSONObject out = new JSONObject();
            out.put("ok", true);
            out.put("printers", arr);
            return out.toString();
        } catch (SecurityException e) {
            return errorJson("bluetooth-permission-missing");
        } catch (Exception e) {
            return errorJson(e);
        }
    }

    @JavascriptInterface
    public String startBleScan() {
        try {
            BluetoothAdapter adapter = getBluetoothAdapter();
            if (adapter == null || !adapter.isEnabled()) return errorJson("bluetooth-off");
            bleScanner = adapter.getBluetoothLeScanner();
            if (bleScanner == null) return errorJson("ble-scanner-unavailable");
            bleScanResults.clear();
            bleScanCallback = new ScanCallback() {
                @Override
                public void onScanResult(int callbackType, ScanResult result) {
                    try {
                        BluetoothDevice d = result.getDevice();
                        if (d == null) return;
                        String address = d.getAddress();
                        for (JSONObject o : bleScanResults) {
                            if (address.equals(o.optString("address"))) return;
                        }
                        JSONObject o = new JSONObject();
                        String name = null;
                        try {
                            name = d.getName();
                        } catch (SecurityException ignored) {
                        }
                        o.put("name", name == null || name.isEmpty() ? address : name);
                        o.put("address", address);
                        o.put("transport", "ble");
                        o.put("rssi", result.getRssi());
                        bleScanResults.add(o);
                    } catch (Exception ignored) {
                    }
                }
            };
            bleScanner.startScan(bleScanCallback);
            mainHandler.postDelayed(() -> {
                try {
                    if (bleScanner != null && bleScanCallback != null) {
                        bleScanner.stopScan(bleScanCallback);
                    }
                } catch (Exception ignored) {
                }
                JSONArray arr = new JSONArray();
                for (JSONObject o : bleScanResults) arr.put(o);
                evaluateJs("window.__vanPrinterBleScan && window.__vanPrinterBleScan(" + arr.toString() + ")");
            }, 8000);
            JSONObject out = new JSONObject();
            out.put("ok", true);
            out.put("scanning", true);
            return out.toString();
        } catch (SecurityException e) {
            return errorJson("bluetooth-permission-missing");
        } catch (Exception e) {
            return errorJson(e);
        }
    }

    @JavascriptInterface
    public String getBleScanResults() {
        try {
            JSONArray arr = new JSONArray();
            for (JSONObject o : bleScanResults) arr.put(o);
            JSONObject out = new JSONObject();
            out.put("ok", true);
            out.put("printers", arr);
            return out.toString();
        } catch (Exception e) {
            return errorJson(e);
        }
    }

    // -------------------------------------------------------------- connect

    @JavascriptInterface
    public String connect(String address, String transport) {
        disconnectQuietly();
        lastError = "";
        if (address == null || address.isEmpty()) return errorJson("empty-address");
        String t = transport == null ? "auto" : transport;
        try {
            if ("classic".equals(t) || "auto".equals(t)) {
                String r = connectClassic(address);
                if (r != null) return r;
                if ("classic".equals(t)) return errorJson("classic-connect-failed: " + lastError);
            }
            if ("ble".equals(t) || "auto".equals(t)) {
                String r = connectBle(address);
                if (r != null) return r;
            }
            return errorJson("connect-failed: " + lastError);
        } catch (SecurityException e) {
            return errorJson("bluetooth-permission-missing");
        } catch (Exception e) {
            return errorJson(e);
        }
    }

    private BluetoothAdapter getBluetoothAdapter() {
        BluetoothManager manager = (BluetoothManager) context.getSystemService(Context.BLUETOOTH_SERVICE);
        if (manager != null && manager.getAdapter() != null) {
            return manager.getAdapter();
        }
        return BluetoothAdapter.getDefaultAdapter();
    }

    private String connectClassic(String address) {
        BluetoothAdapter adapter = getBluetoothAdapter();
        if (adapter == null) {
            lastError = "no-bluetooth-adapter";
            return null;
        }
        BluetoothDevice device;
        try {
            device = adapter.getRemoteDevice(address);
        } catch (IllegalArgumentException e) {
            lastError = "bad-address";
            return null;
        }
        try {
            try {
                adapter.cancelDiscovery();
            } catch (SecurityException ignored) {
            }
            BluetoothSocket socket = openSppSocketWithFallback(device);
            sppSocket = socket;
            sppOut = socket.getOutputStream();
            connectedAddress = address;
            connectedTransport = "classic";
            lastKnownAddress = address;
            lastKnownTransport = "classic";
            try {
                connectedName = device.getName();
            } catch (SecurityException ignored) {
                connectedName = address;
            }
            JSONObject out = new JSONObject();
            out.put("ok", true);
            out.put("transport", "classic");
            out.put("address", address);
            out.put("name", connectedName == null ? JSONObject.NULL : connectedName);
            return out.toString();
        } catch (SecurityException e) {
            lastError = "bluetooth-permission-missing";
            disconnectQuietly();
            return null;
        } catch (IOException e) {
            lastError = e.getMessage() == null ? "spp-io-error" : e.getMessage();
            disconnectQuietly();
            return null;
        } catch (Exception e) {
            lastError = e.getMessage() == null ? "spp-error" : e.getMessage();
            disconnectQuietly();
            return null;
        }
    }

    /**
     * Three-stage RFCOMM connect for broad hardware compatibility across
     * XPrinter, Rongta, MTP, ZJ, Goojprt, Hoin, Bixolon, and Epson printers:
     * 1) Standard secure SPP UUID
     * 2) Insecure SPP UUID (fixes many Chinese/XPrinter chips on Android 10+)
     * 3) Direct RFCOMM channel 1 fallback
     */
    private BluetoothSocket openSppSocketWithFallback(BluetoothDevice device) throws IOException {
        IOException lastIo = null;
        int[] order = new int[]{
            lastWinningSppStrategy,
            lastWinningSppStrategy == 1 ? 0 : 1,
            2
        };
        for (int strategy : order) {
            try {
                BluetoothSocket s = null;
                if (strategy == 0) {
                    s = device.createRfcommSocketToServiceRecord(SPP_UUID);
                } else if (strategy == 1) {
                    s = device.createInsecureRfcommSocketToServiceRecord(SPP_UUID);
                } else {
                    java.lang.reflect.Method m = device.getClass().getMethod("createRfcommSocket", int.class);
                    s = (BluetoothSocket) m.invoke(device, 1);
                }
                if (s != null) {
                    s.connect();
                    lastWinningSppStrategy = strategy;
                    return s;
                }
            } catch (Exception e) {
                if (e instanceof IOException) {
                    lastIo = (IOException) e;
                } else if (e.getCause() instanceof IOException) {
                    lastIo = (IOException) e.getCause();
                }
            }
        }
        throw lastIo != null ? lastIo : new IOException("spp-connect-failed");
    }

    private String connectBle(String address) {
        BluetoothAdapter adapter = getBluetoothAdapter();
        if (adapter == null) {
            lastError = "no-bluetooth-adapter";
            return null;
        }
        BluetoothDevice device;
        try {
            device = adapter.getRemoteDevice(address);
        } catch (IllegalArgumentException e) {
            lastError = "bad-address";
            return null;
        }
        final CountDownLatch connectedLatch = new CountDownLatch(1);
        final CountDownLatch servicesLatch = new CountDownLatch(1);
        final CountDownLatch mtuLatch = new CountDownLatch(1);
        final boolean[] connected = {false};
        final int[] negotiatedChunk = {BLE_DEFAULT_CHUNK};
        final BluetoothGatt[] gattRef = new BluetoothGatt[1];
        BluetoothGattCallback cb = new BluetoothGattCallback() {
            @Override
            public void onConnectionStateChange(BluetoothGatt gatt, int status, int newState) {
                if (newState == BluetoothProfile.STATE_CONNECTED) {
                    connected[0] = true;
                    connectedLatch.countDown();
                    try {
                        gatt.discoverServices();
                    } catch (SecurityException ignored) {
                        servicesLatch.countDown();
                    }
                } else if (newState == BluetoothProfile.STATE_DISCONNECTED) {
                    connectedLatch.countDown();
                    servicesLatch.countDown();
                    mtuLatch.countDown();
                }
            }

            @Override
            public void onServicesDiscovered(BluetoothGatt gatt, int status) {
                servicesLatch.countDown();
            }

            @Override
            public void onMtuChanged(BluetoothGatt gatt, int mtu, int status) {
                if (status == BluetoothGatt.GATT_SUCCESS && mtu > 23) {
                    negotiatedChunk[0] = Math.max(BLE_DEFAULT_CHUNK, Math.min(mtu - 3, BLE_MAX_CHUNK));
                }
                mtuLatch.countDown();
            }

            @Override
            public void onCharacteristicWrite(BluetoothGatt gatt, BluetoothGattCharacteristic characteristic, int status) {
                CountDownLatch latch = bleWriteLatch;
                if (latch != null) latch.countDown();
            }
        };
        try {
            BluetoothGatt gatt = device.connectGatt(context, false, cb);
            gattRef[0] = gatt;
            if (!connectedLatch.await(BLE_CONNECT_TIMEOUT_MS, TimeUnit.MILLISECONDS) || !connected[0]) {
                lastError = "ble-connect-timeout";
                try {
                    gatt.disconnect();
                    gatt.close();
                } catch (Exception ignored) {
                }
                return null;
            }
            servicesLatch.await(8000, TimeUnit.MILLISECONDS);
            BluetoothGattCharacteristic writeChar = findBleWriteCharacteristic(gatt);
            if (writeChar == null) {
                lastError = "ble-no-write-characteristic";
                try {
                    gatt.disconnect();
                    gatt.close();
                } catch (Exception ignored) {
                }
                return null;
            }
            try {
                if (gatt.requestMtu(512)) {
                    mtuLatch.await(1500, TimeUnit.MILLISECONDS);
                }
            } catch (Exception ignored) {
            }
            bleGatt = gatt;
            bleWriteChar = writeChar;
            bleChunkSize = negotiatedChunk[0];
            connectedAddress = address;
            connectedTransport = "ble";
            lastKnownAddress = address;
            lastKnownTransport = "ble";
            try {
                connectedName = device.getName();
            } catch (SecurityException ignored) {
                connectedName = address;
            }
            JSONObject out = new JSONObject();
            out.put("ok", true);
            out.put("transport", "ble");
            out.put("address", address);
            out.put("name", connectedName == null ? JSONObject.NULL : connectedName);
            return out.toString();
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
            lastError = "ble-connect-interrupted";
            return null;
        } catch (SecurityException e) {
            lastError = "bluetooth-permission-missing";
            return null;
        } catch (Exception e) {
            lastError = e.getMessage() == null ? "ble-error" : e.getMessage();
            try {
                if (gattRef[0] != null) {
                    gattRef[0].disconnect();
                    gattRef[0].close();
                }
            } catch (Exception ignored) {
            }
            return null;
        }
    }

    private BluetoothGattCharacteristic findBleWriteCharacteristic(BluetoothGatt gatt) {
        for (UUID serviceUuid : PRINTER_SERVICE_UUIDS) {
            BluetoothGattService service = gatt.getService(serviceUuid);
            if (service == null) continue;
            for (BluetoothGattCharacteristic c : service.getCharacteristics()) {
                int props = c.getProperties();
                if ((props & BluetoothGattCharacteristic.PROPERTY_WRITE_NO_RESPONSE) != 0
                        || (props & BluetoothGattCharacteristic.PROPERTY_WRITE) != 0) {
                    return c;
                }
            }
        }
        for (BluetoothGattService service : gatt.getServices()) {
            for (BluetoothGattCharacteristic c : service.getCharacteristics()) {
                int props = c.getProperties();
                if ((props & BluetoothGattCharacteristic.PROPERTY_WRITE_NO_RESPONSE) != 0
                        || (props & BluetoothGattCharacteristic.PROPERTY_WRITE) != 0) {
                    return c;
                }
            }
        }
        return null;
    }

    @JavascriptInterface
    public String disconnect() {
        disconnectQuietly();
        try {
            JSONObject out = new JSONObject();
            out.put("ok", true);
            return out.toString();
        } catch (Exception e) {
            return errorJson(e);
        }
    }

    public void cleanup() {
        try {
            if (bleScanner != null && bleScanCallback != null) {
                bleScanner.stopScan(bleScanCallback);
            }
        } catch (Exception ignored) {
        }
        disconnectQuietly();
    }

    private void disconnectQuietly() {
        try {
            if (sppOut != null) sppOut.close();
        } catch (Exception ignored) {
        }
        try {
            if (sppSocket != null) sppSocket.close();
        } catch (Exception ignored) {
        }
        sppOut = null;
        sppSocket = null;
        try {
            if (bleGatt != null) {
                bleGatt.disconnect();
                bleGatt.close();
            }
        } catch (Exception ignored) {
        }
        bleGatt = null;
        bleWriteChar = null;
        connectedAddress = null;
        connectedTransport = null;
        connectedName = null;
    }

    // ---------------------------------------------------------------- print

    @JavascriptInterface
    public String printEscPos(String base64) {
        try {
            if (!isConnected()) return errorJson("printer-not-connected");
            byte[] bytes = Base64.decode(base64, Base64.DEFAULT);
            writeBytesWithAutoReconnect(bytes);
            JSONObject out = new JSONObject();
            out.put("ok", true);
            out.put("bytes", bytes.length);
            out.put("transport", connectedTransport);
            return out.toString();
        } catch (Exception e) {
            return errorJson(e);
        }
    }

    /**
     * Print structured receipt lines. linesJson is a JSON array of
     * {text, bold?, align? ("center"|"right"|"left"), size? ("normal"|"large")}.
     * method: "raster" (default, Arabic-safe) or "codepage" (windows-1256).
     */
    @JavascriptInterface
    public String printReceiptLines(String linesJson, String widthMm, String method) {
        try {
            if (!isConnected()) return errorJson("printer-not-connected");
            String m = method == null ? "raster" : method;
            byte[] bytes;
            if ("codepage".equals(m)) {
                bytes = renderCodepage(linesJson, widthMm);
            } else {
                bytes = renderRaster(linesJson, widthMm);
            }
            writeBytesWithAutoReconnect(bytes);
            JSONObject out = new JSONObject();
            out.put("ok", true);
            out.put("bytes", bytes.length);
            out.put("method", m);
            out.put("transport", connectedTransport);
            return out.toString();
        } catch (Exception e) {
            return errorJson(e);
        }
    }

    /**
     * Belt printers frequently power-sleep between customer stops; Android's
     * BluetoothSocket.isConnected() still reports true until write() fails.
     * On first IOException, cleanly tear down, reconnect once to the same
     * printer, and retry writing the receipt so the rep prints in one tap.
     */
    private void writeBytesWithAutoReconnect(byte[] bytes) throws IOException {
        try {
            writeBytes(bytes);
        } catch (IOException firstError) {
            String retryAddr = connectedAddress != null ? connectedAddress : lastKnownAddress;
            String retryTrans = connectedTransport != null ? connectedTransport : lastKnownTransport;
            disconnectQuietly();
            if (retryAddr == null || retryAddr.isEmpty()) {
                throw firstError;
            }
            connect(retryAddr, retryTrans != null ? retryTrans : "auto");
            if (!isConnected()) {
                throw firstError;
            }
            writeBytes(bytes);
        }
    }

    private void writeBytes(byte[] bytes) throws IOException {
        if (sppOut != null) {
            for (int i = 0; i < bytes.length; i += SPP_CHUNK) {
                int len = Math.min(SPP_CHUNK, bytes.length - i);
                sppOut.write(bytes, i, len);
            }
            sppOut.flush();
            return;
        }
        if (bleGatt != null && bleWriteChar != null) {
            int step = Math.max(BLE_DEFAULT_CHUNK, Math.min(bleChunkSize, BLE_MAX_CHUNK));
            boolean supportsNoResp = (bleWriteChar.getProperties() & BluetoothGattCharacteristic.PROPERTY_WRITE_NO_RESPONSE) != 0;
            for (int i = 0; i < bytes.length; i += step) {
                int len = Math.min(step, bytes.length - i);
                boolean isLastChunk = (i + len >= bytes.length);
                byte[] chunk = Arrays.copyOfRange(bytes, i, i + len);
                boolean useWithResp = !supportsNoResp || isLastChunk || ((i / step) % 24 == 23);
                CountDownLatch latch = new CountDownLatch(1);
                bleWriteLatch = latch;
                bleWriteChar.setWriteType(useWithResp
                        ? BluetoothGattCharacteristic.WRITE_TYPE_DEFAULT
                        : BluetoothGattCharacteristic.WRITE_TYPE_NO_RESPONSE);
                bleWriteChar.setValue(chunk);
                boolean started = bleGatt.writeCharacteristic(bleWriteChar);
                if (!started) {
                    bleWriteLatch = null;
                    throw new IOException("ble-write-failed");
                }
                try {
                    if (useWithResp) {
                        latch.await(BLE_WRITE_CALLBACK_TIMEOUT_MS, TimeUnit.MILLISECONDS);
                    } else if (!latch.await(BLE_NO_RESPONSE_PACING_MS, TimeUnit.MILLISECONDS)) {
                        // Fast 4ms pacing floor when stack does not emit no-response callback
                    }
                } catch (InterruptedException e) {
                    Thread.currentThread().interrupt();
                } finally {
                    bleWriteLatch = null;
                }
            }
            return;
        }
        throw new IOException("printer-not-connected");
    }

    // ------------------------------------------------------- codepage render

    private byte[] renderCodepage(String linesJson, String widthMm) throws Exception {
        ByteArrayOutputStream out = new ByteArrayOutputStream();
        Charset arabic = Charset.forName("windows-1256");
        out.write(new byte[]{0x1b, 0x40}); // init
        out.write(new byte[]{0x1b, 0x74, 0x16}); // ESC t 22: Arabic codepage
        JSONArray lines = new JSONArray(linesJson);
        for (int i = 0; i < lines.length(); i++) {
            JSONObject line = lines.getJSONObject(i);
            String text = line.optString("text", "");
            String align = line.optString("align", "right");
            out.write(new byte[]{0x1b, 0x61, (byte) ("center".equals(align) ? 1 : "left".equals(align) ? 0 : 2)});
            if (line.optBoolean("bold", false)) out.write(new byte[]{0x1b, 0x45, 0x01});
            if ("large".equals(line.optString("size", "normal"))) out.write(new byte[]{0x1d, 0x21, 0x11});
            out.write(text.getBytes(arabic));
            out.write(0x0a);
            out.write(new byte[]{0x1d, 0x21, 0x00});
            out.write(new byte[]{0x1b, 0x45, 0x00});
        }
        out.write(new byte[]{0x0a, 0x0a, 0x0a});
        out.write(new byte[]{0x1d, 0x56, 0x42, 0x00}); // partial cut
        return out.toByteArray();
    }

    // --------------------------------------------------------- raster render

    private byte[] renderRaster(String linesJson, String widthMm) throws Exception {
        int dots = "58mm".equals(widthMm) ? 384 : 576; // 48mm / 72mm at 203dpi
        JSONArray lines = new JSONArray(linesJson);

        List<Bitmap> lineBitmaps = new ArrayList<>();
        int totalHeight = 0;
        for (int i = 0; i < lines.length(); i++) {
            JSONObject line = lines.getJSONObject(i);
            Bitmap bm = drawLineBitmap(line, dots);
            lineBitmaps.add(bm);
            totalHeight += bm.getHeight();
        }
        Bitmap full = Bitmap.createBitmap(dots, Math.max(totalHeight, 1), Bitmap.Config.ARGB_8888);
        Canvas canvas = new Canvas(full);
        canvas.drawColor(Color.WHITE);
        int y = 0;
        for (Bitmap bm : lineBitmaps) {
            canvas.drawBitmap(bm, 0, y, null);
            y += bm.getHeight();
            bm.recycle();
        }

        ByteArrayOutputStream out = new ByteArrayOutputStream();
        out.write(new byte[]{0x1b, 0x40}); // init
        out.write(new byte[]{0x1b, 0x61, 0x01}); // center (raster is full-width)
        int bytesPerRow = (dots + 7) / 8;
        // Max single-byte GS v 0 band height (yL=255, yH=0): smooth continuous
        // feed on Classic SPP without firmware truncation on 25-30+ item jobs.
        int rowsPerChunk = 255;
        for (int y0 = 0; y0 < full.getHeight(); y0 += rowsPerChunk) {
            int chunkH = Math.min(rowsPerChunk, full.getHeight() - y0);
            byte[] raster = bitmapToRaster(full, y0, chunkH, dots, bytesPerRow);
            // GS v 0 m xL xH yL yH d...
            out.write(new byte[]{0x1d, 0x76, 0x30, 0x00,
                    (byte) (bytesPerRow & 0xff), (byte) ((bytesPerRow >> 8) & 0xff),
                    (byte) (chunkH & 0xff), (byte) ((chunkH >> 8) & 0xff)});
            out.write(raster);
        }
        out.write(new byte[]{0x0a, 0x0a, 0x0a});
        out.write(new byte[]{0x1d, 0x56, 0x42, 0x00}); // partial cut
        full.recycle();
        return out.toByteArray();
    }

    private Bitmap drawLineBitmap(JSONObject line, int widthDots) {
        String text = line.optString("text", "");
        String trimmed = text.trim();
        // Crisp drawn rules for boxed '+---+' frames and '---'/'===' dividers
        // instead of wrapping ASCII glyphs onto multiple tall bitmap rows.
        boolean isFrameRule = trimmed.length() >= 8 && trimmed.startsWith("+") && trimmed.endsWith("+")
                && trimmed.substring(1, trimmed.length() - 1).matches("-+");
        boolean isDashRule = trimmed.length() >= 8 && trimmed.matches("-+");
        boolean isDoubleRule = trimmed.length() >= 8 && trimmed.matches("=+");
        if (isFrameRule || isDashRule || isDoubleRule) {
            int height = isDoubleRule ? 12 : 8;
            Bitmap bm = Bitmap.createBitmap(widthDots, height, Bitmap.Config.ARGB_8888);
            Canvas canvas = new Canvas(bm);
            canvas.drawColor(Color.WHITE);
            Paint rulePaint = new Paint(Paint.ANTI_ALIAS_FLAG);
            rulePaint.setColor(Color.BLACK);
            rulePaint.setStrokeWidth(isFrameRule ? 2f : 1.5f);
            int pad = 6;
            if (isDoubleRule) {
                canvas.drawLine(pad, 3f, widthDots - pad, 3f, rulePaint);
                canvas.drawLine(pad, 8f, widthDots - pad, 8f, rulePaint);
            } else if (isFrameRule) {
                canvas.drawLine(pad, height / 2f, widthDots - pad, height / 2f, rulePaint);
            } else {
                for (int x = pad; x < widthDots - pad; x += 10) {
                    canvas.drawLine(x, height / 2f, Math.min(x + 6, widthDots - pad), height / 2f, rulePaint);
                }
            }
            return bm;
        }

        boolean bold = line.optBoolean("bold", false);
        String size = line.optString("size", "normal");
        boolean noWrap = line.optBoolean("noWrap", false);
        String align = line.optString("align", "right");
        float textSize = "large".equals(size) ? 36f : "small".equals(size) ? 20f : 24f;

        TextPaint paint = new TextPaint(Paint.ANTI_ALIAS_FLAG);
        paint.setColor(Color.BLACK);
        paint.setTextSize(textSize);
        paint.setFakeBoldText(bold);

        if (noWrap && !text.isEmpty()) {
            float measured = paint.measureText(text);
            float maxW = Math.max(1f, widthDots - 8f);
            if (measured > maxW) {
                textSize = Math.max(14f, (float) Math.floor(textSize * maxW / measured));
                paint.setTextSize(textSize);
            }
        }

        // With TextDirectionHeuristics.RTL:
        // ALIGN_NORMAL = right edge, ALIGN_CENTER = center, ALIGN_OPPOSITE = left edge.
        Layout.Alignment alignment = Layout.Alignment.ALIGN_NORMAL;
        if ("center".equals(align)) alignment = Layout.Alignment.ALIGN_CENTER;
        else if ("left".equals(align)) alignment = Layout.Alignment.ALIGN_OPPOSITE;

        StaticLayout.Builder builder = StaticLayout.Builder.obtain(text, 0, text.length(), paint, widthDots)
                .setAlignment(alignment)
                .setTextDirection(TextDirectionHeuristics.RTL)
                .setLineSpacing(2f, 1.0f)
                .setIncludePad(false);
        if (noWrap) {
            builder.setMaxLines(1);
        }
        StaticLayout layout = builder.build();
        int height = Math.max(layout.getHeight() + 4, (int) (textSize * 1.2f));
        Bitmap bm = Bitmap.createBitmap(widthDots, height, Bitmap.Config.ARGB_8888);
        Canvas canvas = new Canvas(bm);
        canvas.drawColor(Color.WHITE);
        layout.draw(canvas);
        return bm;
    }

    private byte[] bitmapToRaster(Bitmap bm, int y0, int height, int widthDots, int bytesPerRow) {
        byte[] out = new byte[bytesPerRow * height];
        int[] pixels = new int[widthDots * height];
        bm.getPixels(pixels, 0, widthDots, 0, y0, widthDots, height);
        for (int y = 0; y < height; y++) {
            for (int x = 0; x < widthDots; x++) {
                int px = pixels[y * widthDots + x];
                int gray = (Color.red(px) + Color.green(px) + Color.blue(px)) / 3;
                if (gray < 128) {
                    out[y * bytesPerRow + x / 8] |= (byte) (0x80 >> (x % 8));
                }
            }
        }
        return out;
    }

    // --------------------------------------------------------------- helpers

    private void evaluateJs(final String script) {
        mainHandler.post(() -> {
            try {
                webView.evaluateJavascript(script, null);
            } catch (Exception ignored) {
            }
        });
    }

    private String errorJson(String message) {
        lastError = message == null ? "unknown-error" : message;
        try {
            JSONObject o = new JSONObject();
            o.put("ok", false);
            o.put("error", lastError);
            return o.toString();
        } catch (Exception e) {
            return "{\"ok\":false,\"error\":\"unknown-error\"}";
        }
    }

    private String errorJson(Exception e) {
        return errorJson(e.getMessage() == null ? e.getClass().getSimpleName() : e.getMessage());
    }
}
