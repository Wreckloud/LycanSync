package com.lycansync.chat;

import android.content.Context;
import android.content.SharedPreferences;
import android.security.keystore.KeyGenParameterSpec;
import android.security.keystore.KeyProperties;
import android.util.Base64;
import android.webkit.JavascriptInterface;

import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.security.GeneralSecurityException;
import java.security.KeyStore;

import javax.crypto.Cipher;
import javax.crypto.KeyGenerator;
import javax.crypto.SecretKey;
import javax.crypto.spec.GCMParameterSpec;

/**
 * 仅供包内登录页保存当前设备会话。密钥留在 Android Keystore，退出到账号卡片时保留密文。
 *
 * @author Wreckloud
 * @since 2026-12-17
 */
public final class ChatSession {
    private static final String ALIAS = "chat-session";
    private static final String STORE = "AndroidKeyStore";
    private final SharedPreferences preferences;

    ChatSession(Context context) {
        preferences = context.getSharedPreferences(ALIAS, Context.MODE_PRIVATE);
    }

    private SecretKey key(boolean create) throws GeneralSecurityException, IOException {
        KeyStore store = KeyStore.getInstance(STORE);
        store.load(null);
        SecretKey key = (SecretKey) store.getKey(ALIAS, null);
        if (key != null || !create) return key;
        KeyGenerator generator = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, STORE);
        generator.init(new KeyGenParameterSpec.Builder(ALIAS, KeyProperties.PURPOSE_ENCRYPT | KeyProperties.PURPOSE_DECRYPT)
                .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE).build());
        return generator.generateKey();
    }

    @JavascriptInterface
    public String restore() {
        // 空串表示未登录。读取失败单独提示，避免在系统暂时不可用时覆盖账号。
        String saved = preferences.getString("token", null);
        if (saved == null) return "";
        try {
            byte[] iv = Base64.decode(preferences.getString("iv", ""), Base64.NO_WRAP);
            Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
            cipher.init(Cipher.DECRYPT_MODE, key(false), new GCMParameterSpec(128, iv));
            return new String(cipher.doFinal(Base64.decode(saved, Base64.NO_WRAP)), StandardCharsets.US_ASCII);
        } catch (GeneralSecurityException | IOException | IllegalArgumentException failure) {
            return null;
        }
    }

    @JavascriptInterface
    public boolean remember(String token) {
        if (token == null || !token.matches("[A-Za-z0-9_-]{43}")) return false;
        try {
            Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
            cipher.init(Cipher.ENCRYPT_MODE, key(true));
            byte[] encrypted = cipher.doFinal(token.getBytes(StandardCharsets.US_ASCII));
            // 配对或链接兑换后仍需点一次登录，确认前重启也不能跳过。
            return preferences.edit().putString("token", Base64.encodeToString(encrypted, Base64.NO_WRAP))
                    .putString("iv", Base64.encodeToString(cipher.getIV(), Base64.NO_WRAP))
                    .putBoolean("manual", true).commit();
        } catch (GeneralSecurityException | IOException failure) {
            return false;
        }
    }

    @JavascriptInterface
    public boolean requiresLogin() {
        return preferences.getBoolean("manual", true);
    }

    @JavascriptInterface
    public boolean setManualLogin(boolean manual) {
        return preferences.edit().putBoolean("manual", manual).commit();
    }

    @JavascriptInterface
    public boolean clear() {
        return preferences.edit().clear().commit();
    }
}
