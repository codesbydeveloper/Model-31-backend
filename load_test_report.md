# Model 31 Voice Load Test — 15 calls at once (local)

Generated: 2026-12-24T10:15:18.855Z  
Dealer: `dlr_driveus` (local DB `model-31`) · Wall time for all calls: 7s  
Path: `voiceEngine.startCall` → `voiceEngine.handleTurn` (real Brain + OpenAI), all calls started at the same moment. Carrier network and speech-to-text time are not included.

## Summary

| Measure | Value |
|---------|-------|
| Calls started | 15 |
| Caller turns answered | 60 |
| Errors | 0 |
| Greeting time (p50 / p95 / max) | 181 / 204 / 204 ms |
| Turn time average | 995 ms |
| Turn time p50 / p95 / max | 318 / 2260 / 3076 ms |
| Turns over 3s (logged, not blocked) | 1 |

## Slowest turns (over 3s)

| Call | Caller said | Time |
|------|-------------|------|
| 2 | ¿Cuánto cuesta? | 3076 ms |

## Per call

| Call | Carrier | Turns | Total | Slowest turn |
|------|---------|-------|-------|--------------|
| 1 | twilio | 4 | 3839 ms | 2024 ms |
| 2 | telnyx | 4 | 6870 ms | 3076 ms |
| 3 | plivo | 4 | 2751 ms | 2027 ms |
| 4 | twilio | 4 | 4548 ms | 2364 ms |
| 5 | telnyx | 4 | 3361 ms | 2032 ms |
| 6 | plivo | 4 | 3882 ms | 1706 ms |
| 7 | twilio | 4 | 5874 ms | 1991 ms |
| 8 | telnyx | 4 | 2932 ms | 2260 ms |
| 9 | plivo | 4 | 4638 ms | 2181 ms |
| 10 | twilio | 4 | 4075 ms | 2028 ms |
| 11 | telnyx | 4 | 3884 ms | 2014 ms |
| 12 | plivo | 4 | 5325 ms | 1904 ms |
| 13 | twilio | 4 | 2724 ms | 2019 ms |
| 14 | telnyx | 4 | 3851 ms | 2010 ms |
| 15 | plivo | 4 | 3854 ms | 2280 ms |

## Transcripts with timings

### Call 1 · twilio
- _Greeting_ — 189 ms
- **Caller:** Hi, do you still have the white F-150?
  - **AI** (311 ms): Yes, we've got a 2024 Ford F-150 XLT in Oxford White with 9,800 miles at $44,900 plus tax and dealer fees.
- **Caller:** How many miles does it have?
  - **AI** (2024 ms): The 2024 Ford F-150 XLT has 9,800 miles on it.
- **Caller:** What's the price?
  - **AI** (1279 ms): The 2024 Ford F-150 XLT is priced at $44,900 plus tax and dealer fees.
- **Caller:** Can I come tomorrow at 3 PM?
  - **AI** (34 ms): Perfect, Friday at 3:00 PM. What's your full name?

### Call 2 · telnyx
- _Greeting_ — 190 ms
- **Caller:** Hola, quiero ver la troca Ford F-150
  - **AI** (310 ms) _[es]_: Sí, tenemos un 2024 Ford F-150 XLT en Oxford White con 9,800 millas en cuarenta y cuatro mil novecientos dólares, más impuestos y cargos del dealer.
- **Caller:** ¿Cuántas millas tiene?
  - **AI** (1924 ms) _[es]_: El 2024 Ford F-150 XLT tiene noventa y ocho cientos millas.
- **Caller:** ¿Cuánto cuesta?
  - **AI** (3076 ms) _[es]_: El 2024 Ford F-150 XLT tiene un precio de cuarenta y cuatro mil novecientos dólares, más impuestos y cargos del dealer.
- **Caller:** ¿Puedo ir mañana a las tres?
  - **AI** (1370 ms) _[es]_: Claro, podemos verlo mañana a las tres.

### Call 3 · plivo
- _Greeting_ — 200 ms
- **Caller:** Tell me about the Honda Civic
  - **AI** (301 ms): Yes, we've got a 2023 Honda Civic EX in Silver with 14,200 miles at $25,900 plus tax and dealer fees.
- **Caller:** Actually forget the Honda, tell me about the Silverado
  - **AI** (167 ms): Yes, we've got a 2022 Chevrolet Silverado 1500 LT in White with 31,800 miles at $38,900 plus tax and dealer fees.
- **Caller:** I have a 2019 Accord to trade in
  - **AI** (2027 ms): Got it! We can appraise your 2019 Accord in person.
- **Caller:** Saturday at 11 works
  - **AI** (56 ms): Perfect, Saturday at 11:00 AM. What's your full name?

### Call 4 · twilio
- _Greeting_ — 181 ms
- **Caller:** Hola, busco la Silverado
  - **AI** (315 ms) _[es]_: Sí, tenemos un 2022 Chevrolet Silverado 1500 LT en White con 31,800 millas en treinta y ocho mil novecientos dólares, más impuestos y cargos del dealer.
- **Caller:** Let's speak English now
  - **AI** (67 ms): Sure, let's continue in English. How can I help you today?
- **Caller:** What's the monthly payment with zero down?
  - **AI** (2364 ms): I can't provide monthly payment details, but I can help you with the asking price for the 2022 Chevrolet Silverado 1500 LT, which is $38,900 plus tax and dealer fees.
- **Caller:** Ok, thanks
  - **AI** (1621 ms): You're welcome! Are you interested in coming in to check out the 2022 Chevrolet Silverado 1500 LT?

### Call 5 · telnyx
- _Greeting_ — 185 ms
- **Caller:** Do you have a Lamborghini Urus?
  - **AI** (2032 ms): We don't have any Lamborghini Urus models in now.
- **Caller:** Ok what trucks do you have?
  - **AI** (1097 ms): We don't have any trucks in now.
- **Caller:** Tell me about the F-150
  - **AI** (27 ms): Yes, we've got a 2024 Ford F-150 XLT in Oxford White with 9,800 miles at $44,900 plus tax and dealer fees.
- **Caller:** Can I test drive it today?
  - **AI** (20 ms): What time works today?

### Call 6 · plivo
- _Greeting_ — 204 ms
- **Caller:** Hi, do you still have the white F-150?
  - **AI** (310 ms): Yes, we've got a 2024 Ford F-150 XLT in Oxford White with 9,800 miles at $44,900 plus tax and dealer fees.
- **Caller:** How many miles does it have?
  - **AI** (1706 ms): The 2024 Ford F-150 XLT has 9,800 miles on it.
- **Caller:** What's the price?
  - **AI** (1648 ms): The 2024 Ford F-150 XLT is priced at $44,900 plus tax and dealer fees.
- **Caller:** Can I come tomorrow at 3 PM?
  - **AI** (14 ms): Perfect, Friday at 3:00 PM. What's your full name?

### Call 7 · twilio
- _Greeting_ — 178 ms
- **Caller:** Hola, quiero ver la troca Ford F-150
  - **AI** (312 ms) _[es]_: Sí, tenemos un 2024 Ford F-150 XLT en Oxford White con 9,800 millas en cuarenta y cuatro mil novecientos dólares, más impuestos y cargos del dealer.
- **Caller:** ¿Cuántas millas tiene?
  - **AI** (1991 ms) _[es]_: El 2024 Ford F-150 XLT tiene nueve mil ochocientos millas.
- **Caller:** ¿Cuánto cuesta?
  - **AI** (1598 ms) _[es]_: El 2024 Ford F-150 XLT tiene un precio de cuarenta y cuatro mil novecientos dólares, más impuestos y cargos del dealer.
- **Caller:** ¿Puedo ir mañana a las tres?
  - **AI** (1794 ms) _[es]_: Claro, el 2024 Ford F-150 XLT está disponible.

### Call 8 · telnyx
- _Greeting_ — 181 ms
- **Caller:** Tell me about the Honda Civic
  - **AI** (317 ms): Yes, we've got a 2023 Honda Civic EX in Silver with 14,200 miles at $25,900 plus tax and dealer fees.
- **Caller:** Actually forget the Honda, tell me about the Silverado
  - **AI** (167 ms): Yes, we've got a 2022 Chevrolet Silverado 1500 LT in White with 31,800 miles at $38,900 plus tax and dealer fees.
- **Caller:** I have a 2019 Accord to trade in
  - **AI** (2260 ms): Great, I see you have a 2019 Accord to trade in. Our team will appraise that when you come in.
- **Caller:** Saturday at 11 works
  - **AI** (8 ms): Perfect, Saturday at 11:00 AM. What's your full name?

### Call 9 · plivo
- _Greeting_ — 181 ms
- **Caller:** Hola, busco la Silverado
  - **AI** (315 ms) _[es]_: Sí, tenemos un 2022 Chevrolet Silverado 1500 LT en White con 31,800 millas en treinta y ocho mil novecientos dólares, más impuestos y cargos del dealer.
- **Caller:** Let's speak English now
  - **AI** (70 ms): Sure, let's continue in English. How can I help you today?
- **Caller:** What's the monthly payment with zero down?
  - **AI** (2181 ms): I can't provide monthly payment details, but I'd love to help you explore the 2022 Chevrolet Silverado 1500 LT. Would you like to come in and take it for a test drive?
- **Caller:** Ok, thanks
  - **AI** (1891 ms): I’d love to help you with the 2022 Chevrolet Silverado 1500 LT!

### Call 10 · twilio
- _Greeting_ — 172 ms
- **Caller:** Do you have a Lamborghini Urus?
  - **AI** (2028 ms): We don't have any Lamborghini Urus models in now.
- **Caller:** Ok what trucks do you have?
  - **AI** (1804 ms): We don't have any trucks in now.
- **Caller:** Tell me about the F-150
  - **AI** (51 ms): Yes, we've got a 2024 Ford F-150 XLT in Oxford White with 9,800 miles at $44,900 plus tax and dealer fees.
- **Caller:** Can I test drive it today?
  - **AI** (19 ms): What time works today?

### Call 11 · telnyx
- _Greeting_ — 172 ms
- **Caller:** Hi, do you still have the white F-150?
  - **AI** (316 ms): Yes, we've got a 2024 Ford F-150 XLT in Oxford White with 9,800 miles at $44,900 plus tax and dealer fees.
- **Caller:** How many miles does it have?
  - **AI** (2014 ms): The 2024 Ford F-150 XLT has 9,800 miles on it.
- **Caller:** What's the price?
  - **AI** (1371 ms): The asking price for the 2024 Ford F-150 XLT is $44,900 plus tax and dealer fees.
- **Caller:** Can I come tomorrow at 3 PM?
  - **AI** (11 ms): Perfect, Friday at 3:00 PM. What's your full name?

### Call 12 · plivo
- _Greeting_ — 184 ms
- **Caller:** Hola, quiero ver la troca Ford F-150
  - **AI** (309 ms) _[es]_: Sí, tenemos un 2024 Ford F-150 XLT en Oxford White con 9,800 millas en cuarenta y cuatro mil novecientos dólares, más impuestos y cargos del dealer.
- **Caller:** ¿Cuántas millas tiene?
  - **AI** (1904 ms) _[es]_: El 2024 Ford F-150 XLT tiene nueve mil ochocientos millas.
- **Caller:** ¿Cuánto cuesta?
  - **AI** (1658 ms) _[es]_: El 2024 Ford F-150 XLT tiene un precio de cuarenta y cuatro mil novecientos dólares, más impuestos y cargos del dealer.
- **Caller:** ¿Puedo ir mañana a las tres?
  - **AI** (1270 ms) _[es]_: Claro, puede venir mañana a las tres.

### Call 13 · twilio
- _Greeting_ — 164 ms
- **Caller:** Tell me about the Honda Civic
  - **AI** (318 ms): Yes, we've got a 2023 Honda Civic EX in Silver with 14,200 miles at $25,900 plus tax and dealer fees.
- **Caller:** Actually forget the Honda, tell me about the Silverado
  - **AI** (168 ms): Yes, we've got a 2022 Chevrolet Silverado 1500 LT in White with 31,800 miles at $38,900 plus tax and dealer fees.
- **Caller:** I have a 2019 Accord to trade in
  - **AI** (2019 ms): Got it! Our team will appraise your 2019 Accord in person.
- **Caller:** Saturday at 11 works
  - **AI** (55 ms): Perfect, Saturday at 11:00 AM. What's your full name?

### Call 14 · telnyx
- _Greeting_ — 176 ms
- **Caller:** Hola, busco la Silverado
  - **AI** (305 ms) _[es]_: Sí, tenemos un 2022 Chevrolet Silverado 1500 LT en White con 31,800 millas en treinta y ocho mil novecientos dólares, más impuestos y cargos del dealer.
- **Caller:** Let's speak English now
  - **AI** (63 ms): Sure, let's continue in English. How can I help you today?
- **Caller:** What's the monthly payment with zero down?
  - **AI** (2010 ms): I can't provide monthly payment details, but I'd love to help you explore the 2022 Chevrolet Silverado 1500 LT. Are you planning to trade in a vehicle?
- **Caller:** Ok, thanks
  - **AI** (1298 ms): I appreciate your interest in the 2022 Chevrolet Silverado 1500 LT!

### Call 15 · plivo
- _Greeting_ — 171 ms
- **Caller:** Do you have a Lamborghini Urus?
  - **AI** (2280 ms): We don't have any Lamborghini Urus models in now.
- **Caller:** Ok what trucks do you have?
  - **AI** (1335 ms): We don't have any trucks in now, but I can help you find something similar.
- **Caller:** Tell me about the F-150
  - **AI** (47 ms): Yes, we've got a 2024 Ford F-150 XLT in Oxford White with 9,800 miles at $44,900 plus tax and dealer fees.
- **Caller:** Can I test drive it today?
  - **AI** (23 ms): What time works today?
