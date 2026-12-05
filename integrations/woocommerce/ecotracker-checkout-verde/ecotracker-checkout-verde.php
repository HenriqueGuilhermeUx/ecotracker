<?php
/**
 * Plugin Name: EcoTracker Checkout Verde
 * Description: Oferece ao cliente a compensação de carbono da entrega no checkout do WooCommerce, com certificado por pedido.
 * Version: 1.0.0
 * Author: EcoTracker
 * Requires PHP: 7.4
 * WC requires at least: 6.0
 * Text Domain: ecotracker-checkout-verde
 *
 * Fluxo: o cliente marca a opção → o plugin cota no servidor (peso do carrinho + CEPs)
 * e adiciona a taxa → quando o pedido é pago, confirma no EcoTracker com a chave
 * secreta e guarda o link do certificado no pedido e no e-mail do cliente.
 * Nenhuma chave secreta vai para o navegador.
 */

if (!defined('ABSPATH')) exit;

final class EcoTracker_Checkout_Verde {
    const OPT = 'ecotracker_checkout_verde';
    const FIELD = 'ecotracker_offset_optin';

    public static function init() {
        add_action('admin_menu', [__CLASS__, 'admin_menu']);
        add_action('admin_init', [__CLASS__, 'register_settings']);
        if (!class_exists('WooCommerce') || !self::opt('public_key') || !self::opt('secret_key')) return;

        add_action('woocommerce_review_order_before_payment', [__CLASS__, 'render_checkbox']);
        add_action('woocommerce_checkout_update_order_review', [__CLASS__, 'capture_optin']);
        add_action('woocommerce_cart_calculate_fees', [__CLASS__, 'add_fee']);
        add_action('woocommerce_checkout_create_order', [__CLASS__, 'attach_to_order'], 10, 2);
        add_action('woocommerce_payment_complete', [__CLASS__, 'commit']);
        add_action('woocommerce_order_status_processing', [__CLASS__, 'commit']);
        add_action('woocommerce_order_status_completed', [__CLASS__, 'commit']);
        add_action('woocommerce_order_status_cancelled', [__CLASS__, 'cancel']);
        add_action('woocommerce_order_status_refunded', [__CLASS__, 'cancel']);
        add_action('woocommerce_email_after_order_table', [__CLASS__, 'email_certificate'], 10, 2);
        add_action('wp_footer', [__CLASS__, 'checkout_script']);
    }

    /* ---------- Configuração ---------- */

    public static function opt($key, $default = '') {
        $options = get_option(self::OPT, []);
        return isset($options[$key]) && $options[$key] !== '' ? $options[$key] : $default;
    }

    public static function admin_menu() {
        add_submenu_page('woocommerce', 'Checkout Verde', 'Checkout Verde', 'manage_woocommerce', 'ecotracker-checkout-verde', [__CLASS__, 'settings_page']);
    }

    public static function register_settings() {
        register_setting(self::OPT, self::OPT, ['sanitize_callback' => [__CLASS__, 'sanitize']]);
    }

    public static function sanitize($input) {
        $out = [];
        foreach (['api_url', 'public_key', 'secret_key', 'origin_cep', 'label'] as $key) {
            $out[$key] = isset($input[$key]) ? sanitize_text_field($input[$key]) : '';
        }
        $out['default_weight_kg'] = isset($input['default_weight_kg']) ? max(0.05, floatval(str_replace(',', '.', $input['default_weight_kg']))) : 0.5;
        $out['preselect'] = !empty($input['preselect']) ? '1' : '';
        // Mantém a chave secreta anterior se o campo vier vazio.
        if ($out['secret_key'] === '') $out['secret_key'] = self::opt('secret_key');
        return $out;
    }

    public static function settings_page() {
        $o = get_option(self::OPT, []);
        $v = function ($k, $d = '') use ($o) { return esc_attr(isset($o[$k]) ? $o[$k] : $d); };
        ?>
        <div class="wrap"><h1>EcoTracker Checkout Verde</h1>
        <p>Peça as chaves ao EcoTracker. Comece com a chave de teste (sandbox): os pedidos geram certificado marcado como TESTE e nada é faturado.</p>
        <form method="post" action="options.php"><?php settings_fields(self::OPT); ?>
        <table class="form-table">
          <tr><th>URL da API</th><td><input class="regular-text" name="<?php echo self::OPT; ?>[api_url]" value="<?php echo $v('api_url', 'https://ecotracker-api-cik7.onrender.com'); ?>"></td></tr>
          <tr><th>Chave pública (eco_pk_)</th><td><input class="regular-text" name="<?php echo self::OPT; ?>[public_key]" value="<?php echo $v('public_key'); ?>"></td></tr>
          <tr><th>Chave secreta (eco_sk_)</th><td><input class="regular-text" type="password" autocomplete="new-password" name="<?php echo self::OPT; ?>[secret_key]" placeholder="<?php echo self::opt('secret_key') ? '•••••• (salva; preencha só para trocar)' : ''; ?>"></td></tr>
          <tr><th>CEP de origem (expedição)</th><td><input name="<?php echo self::OPT; ?>[origin_cep]" value="<?php echo $v('origin_cep', get_option('woocommerce_store_postcode')); ?>"></td></tr>
          <tr><th>Peso padrão por pedido (kg)</th><td><input name="<?php echo self::OPT; ?>[default_weight_kg]" value="<?php echo $v('default_weight_kg', '0.5'); ?>"><p class="description">Usado quando os produtos não têm peso cadastrado.</p></td></tr>
          <tr><th>Texto da opção</th><td><input class="regular-text" name="<?php echo self::OPT; ?>[label]" value="<?php echo $v('label'); ?>" placeholder="Usa o texto padrão do EcoTracker"></td></tr>
          <tr><th>Já vir marcada</th><td><label><input type="checkbox" name="<?php echo self::OPT; ?>[preselect]" value="1" <?php checked($v('preselect'), '1'); ?>> Não recomendado: o Código de Defesa do Consumidor desaconselha cobrar itens pré-marcados.</label></td></tr>
        </table><?php submit_button(); ?></form></div>
        <?php
    }

    /* ---------- API ---------- */

    private static function api($path, $body, $secret = false) {
        $headers = ['Content-Type' => 'application/json'];
        if ($secret) $headers['Authorization'] = 'Bearer ' . self::opt('secret_key');
        $response = wp_remote_post(rtrim(self::opt('api_url', 'https://ecotracker-api-cik7.onrender.com'), '/') . $path, [
            'timeout' => 8,
            'headers' => $headers,
            'body' => wp_json_encode($body),
        ]);
        if (is_wp_error($response)) return $response;
        $code = wp_remote_retrieve_response_code($response);
        $json = json_decode(wp_remote_retrieve_body($response), true);
        if ($code >= 400) return new WP_Error('ecotracker_http_' . $code, isset($json['error']) ? $json['error'] : 'Erro no EcoTracker');
        return $json;
    }

    private static function cart_weight_kg() {
        $weight = WC()->cart ? floatval(WC()->cart->get_cart_contents_weight()) : 0;
        $unit = get_option('woocommerce_weight_unit', 'kg');
        if ($unit === 'g') $weight /= 1000;
        elseif ($unit === 'lbs') $weight *= 0.453592;
        elseif ($unit === 'oz') $weight *= 0.0283495;
        return $weight > 0 ? $weight : floatval(self::opt('default_weight_kg', 0.5));
    }

    private static function destination_cep() {
        $customer = WC()->customer;
        if (!$customer) return '';
        return $customer->get_shipping_postcode() ?: $customer->get_billing_postcode();
    }

    /** Cotação no servidor, com cache curto por peso + CEPs. */
    private static function quote() {
        $destination = preg_replace('/\D/', '', self::destination_cep());
        $origin = preg_replace('/\D/', '', self::opt('origin_cep', get_option('woocommerce_store_postcode')));
        if (strlen($destination) !== 8 || strlen($origin) !== 8) return null;
        $weight = round(self::cart_weight_kg(), 3);
        $cache_key = 'eco_q_' . md5(self::opt('public_key') . "|$origin|$destination|$weight");
        $cached = get_transient($cache_key);
        if ($cached) return $cached;
        $quote = self::api('/api/checkout-offset/v1/quote', [
            'publicKey' => self::opt('public_key'),
            'weightKg' => $weight,
            'originCep' => $origin,
            'destinationCep' => $destination,
        ]);
        if (is_wp_error($quote) || empty($quote['quoteToken'])) return null;
        set_transient($cache_key, $quote, 30 * MINUTE_IN_SECONDS);
        return $quote;
    }

    /* ---------- Checkout ---------- */

    private static function opted_in() {
        $value = WC()->session ? WC()->session->get(self::FIELD) : null;
        if ($value === null) return self::opt('preselect') === '1';
        return $value === 'yes';
    }

    public static function render_checkbox() {
        $quote = self::quote();
        if (!$quote) return;
        $label = self::opt('label') ?: $quote['claim']['label'];
        $grams = $quote['kgCO2e'] < 1 ? round($quote['kgCO2e'] * 1000) . ' g' : number_format($quote['kgCO2e'], 2, ',', '.') . ' kg';
        echo '<div id="ecotracker-checkout-verde" style="border:1px solid #cfe5d3;background:#f4faf5;border-radius:10px;padding:12px;margin:0 0 16px">';
        echo '<label style="display:flex;gap:10px;align-items:flex-start;cursor:pointer">';
        echo '<input type="checkbox" name="' . esc_attr(self::FIELD) . '" value="yes" ' . checked(self::opted_in(), true, false) . ' style="margin-top:3px">';
        echo '<span><strong>' . esc_html($label) . '</strong> <span style="color:#15803d;white-space:nowrap">+ ' . wp_kses_post(wc_price($quote['priceBrl'])) . '</span>';
        if ($quote['mode'] === 'sandbox') echo ' <small style="background:#fef3c7;color:#92400e;border-radius:4px;padding:0 5px">TESTE</small>';
        echo '<br><small style="color:#4b6355">Estimativa de ' . esc_html($grams) . ' de CO₂e no transporte · ' . intval($quote['ecotUnits']) . ' ECOT com lastro em projeto ambiental identificado. Você recebe o certificado por e-mail.</small></span>';
        echo '</label></div>';
    }

    public static function capture_optin($post_data) {
        parse_str($post_data, $data);
        if (WC()->session) WC()->session->set(self::FIELD, (isset($data[self::FIELD]) && $data[self::FIELD] === 'yes') ? 'yes' : 'no');
    }

    public static function add_fee($cart) {
        if (is_admin() && !defined('DOING_AJAX')) return;
        if (!self::opted_in()) return;
        // No envio final do checkout o campo chega em $_POST.
        if (isset($_POST['woocommerce-process-checkout-nonce']) && empty($_POST[self::FIELD])) return; // phpcs:ignore
        $quote = self::quote();
        if (!$quote) return;
        WC()->session->set('ecotracker_quote_token', $quote['quoteToken']);
        $cart->add_fee(__('Compensação de carbono (Checkout Verde)', 'ecotracker-checkout-verde'), floatval($quote['priceBrl']), false);
    }

    public static function attach_to_order($order, $data) {
        $has_fee = false;
        foreach ($order->get_fees() as $fee) {
            if (strpos($fee->get_name(), 'Checkout Verde') !== false) $has_fee = true;
        }
        if (!$has_fee || !WC()->session) return;
        $order->update_meta_data('_ecotracker_quote_token', WC()->session->get('ecotracker_quote_token'));
        WC()->session->__unset('ecotracker_quote_token');
    }

    public static function checkout_script() {
        if (!function_exists('is_checkout') || !is_checkout()) return;
        echo "<script>jQuery(function($){ $(document.body).on('change','input[name=\"" . esc_js(self::FIELD) . "\"]',function(){ $(document.body).trigger('update_checkout'); }); });</script>";
    }

    /* ---------- Pós-pagamento ---------- */

    public static function commit($order_id) {
        $order = wc_get_order($order_id);
        if (!$order || $order->get_meta('_ecotracker_certificate_url')) return;
        $token = $order->get_meta('_ecotracker_quote_token');
        if (!$token) return;
        $result = self::api('/api/checkout-offset/v1/commit', [
            'quoteToken' => $token,
            'externalOrderId' => (string) $order->get_order_number(),
            'customerEmail' => $order->get_billing_email() ?: null,
        ], true);
        if (is_wp_error($result)) {
            $order->add_order_note('Checkout Verde: falha ao confirmar no EcoTracker (' . $result->get_error_message() . '). Será tentado de novo na próxima mudança de status.');
            return;
        }
        $order->update_meta_data('_ecotracker_certificate_url', esc_url_raw($result['certificateUrl']));
        $order->save();
        $order->add_order_note(sprintf('Checkout Verde: %d ECOT registrados (%s). Certificado: %s', intval($result['ecotUnits']), $result['status'], $result['certificateUrl']));
    }

    public static function cancel($order_id) {
        $order = wc_get_order($order_id);
        if (!$order || !$order->get_meta('_ecotracker_certificate_url') || $order->get_meta('_ecotracker_cancelled')) return;
        $result = self::api('/api/checkout-offset/v1/cancel', ['externalOrderId' => (string) $order->get_order_number()], true);
        if (is_wp_error($result)) {
            $order->add_order_note('Checkout Verde: falha ao cancelar no EcoTracker (' . $result->get_error_message() . ').');
            return;
        }
        $order->update_meta_data('_ecotracker_cancelled', '1');
        $order->save();
        $order->add_order_note('Checkout Verde: compensação cancelada no EcoTracker.');
    }

    public static function email_certificate($order, $sent_to_admin) {
        $url = $order->get_meta('_ecotracker_certificate_url');
        if (!$url || $sent_to_admin) return;
        echo '<p style="margin:16px 0">🌱 Obrigado por compensar a emissão da sua entrega. <a href="' . esc_url($url) . '">Veja o seu certificado Checkout Verde</a>.</p>';
    }
}

add_action('plugins_loaded', ['EcoTracker_Checkout_Verde', 'init']);
add_action('before_woocommerce_init', function () {
    if (class_exists('\Automattic\WooCommerce\Utilities\FeaturesUtil')) {
        \Automattic\WooCommerce\Utilities\FeaturesUtil::declare_compatibility('custom_order_tables', __FILE__, true);
    }
});
