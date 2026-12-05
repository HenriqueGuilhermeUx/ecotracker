# Checkout Verde

Compensação (ou contribuição climática) da emissão da entrega, oferecida pelo lojista no checkout dele.

## Modelo de negócio

- O **lojista cobra o cliente final** junto com o pedido (taxa no carrinho).
- O EcoTracker **aloca ECOT por pedido** e emite um certificado público.
- No fechamento do mês o EcoTracker **fatura o lojista** pelo total dos pedidos em modo `live`.
- Não existe pagamento ao vivo nesta trilha (ver `docs/NO_LIVE_PAYMENT`): o dinheiro vem do lojista via fatura/NF.

## Fluxo

1. **Cotação** — `POST /api/checkout-offset/v1/quote` (chave pública). Retorna kg CO₂e, ECOT, preço e um `quoteToken` assinado (HMAC).
2. **Pedido pago** — o servidor da loja chama `POST /api/checkout-offset/v1/commit` com `Authorization: Bearer eco_sk_...`, o `quoteToken` e o `externalOrderId`. Idempotente por pedido.
   - `sandbox`: grava o pedido, não aloca ECOT, certificado marcado TESTE.
   - `live`: aloca ECOT em lotes ativos verificados (FIFO, `FOR UPDATE`). Sem saldo, o pedido fica `pending_allocation` e um worker tenta de novo a cada 10 min — o pedido do cliente **nunca é recusado**.
   - Cotação vencida é aceita até `CHECKOUT_OFFSET_COMMIT_GRACE_DAYS` (Pix agendado, boleto), porque o preço já foi cobrado.
3. **Cancelamento** — `POST /api/checkout-offset/v1/cancel` devolve o ECOT ao lote enquanto o mês não foi faturado.
4. **Certificado** — `GET /api/checkout-offset/v1/certificates/:code` (HTML; `?format=json` para JSON).
5. **Resumo do lojista** — `GET /api/checkout-offset/v1/summary?month=AAAA-MM`.

## Cálculo

`kg CO₂e = peso(t) × distância(km) × fator(kg CO₂e/t·km) + última milha (van) + pegada extra do produto`

Distância, em ordem de preferência:

1. `distanceKm` informado pela loja (ex.: retornado pela transportadora);
2. coordenadas de origem/destino → rota real no **Valhalla** (`VALHALLA_URL`), senão linha reta × 1,3;
3. CEPs → UF → capitais, linha reta × 1,3; mesma UF usa `CHECKOUT_OFFSET_INTRA_STATE_KM`.

Os fatores padrão (`0,107` caminhão, `1,13` aéreo, `0,6` van, em kg CO₂e/t·km) são **valores de referência**. Antes de produção, conferir contra a tabela vigente (DESNZ/DEFRA "Freighting goods" ou GHG Protocol Brasil) e ajustar por variável de ambiente.

Preço: `ceil(kg × multiplicador)` ECOT (mínimo 1) × preço por kg, arredondado para cima no centavo. Multiplicador 1×, 2× ou 3× ("impacto em dobro").

## Claim

Por padrão o texto é **"Contribuir com um projeto climático…"**. Só use `CHECKOUT_OFFSET_CLAIM=offset` ("Compensar…") quando os lotes usados estiverem na prateleira *Compensação Verificada* da `POLITICA_LOTES_COMPENSACAO.md`.

## Operação (admin)

| Ação | Endpoint |
|---|---|
| Cadastrar lojista (devolve a chave secreta **uma única vez**) | `POST /api/admin/checkout-offset/merchants` |
| Listar | `GET /api/admin/checkout-offset/merchants` |
| Ir para produção / pausar / domínios / preço | `PATCH /api/admin/checkout-offset/merchants/:id` |
| Trocar chave secreta | `POST /api/admin/checkout-offset/merchants/:id/rotate-secret` |
| Fechamento do mês | `GET /api/admin/checkout-offset/settlement?month=AAAA-MM` |
| Marcar faturado (NF) | `POST /api/admin/checkout-offset/settlement/:merchantId` `{ month, reference }` |
| Forçar realocação | `POST /api/admin/checkout-offset/retry-allocations` |

Para ir a `live` é obrigatório cadastrar os domínios da loja (`allowedOrigins`, aceita `*.dominio.com`).

## Integrações

- **Widget** (`frontend/public/checkout-verde.js`) — qualquer loja; ver `/checkout-verde/` para o snippet e a demo (`?key=eco_pk_...`).
- **WooCommerce** (`integrations/woocommerce/ecotracker-checkout-verde/`) — cota no servidor, adiciona a taxa, confirma no pagamento, cancela no estorno e coloca o certificado no e-mail. Compactar a pasta em `.zip` e instalar em *Plugins → Adicionar novo → Enviar plugin*.
- Próximos: app Nuvemshop (OAuth + Checkout API), plugin Medusa (`medusajs/medusa`, MIT) e Bagisto.
