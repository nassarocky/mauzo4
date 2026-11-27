import 'package:flutter_test/flutter_test.dart';
import 'package:mauzo/utils/azampay_provider.dart';

void main() {
  test('detects Mpesa for 076 test number', () {
    expect(azamPayProviderForPhone('0765908208'), 'Mpesa');
    expect(azamPayProviderForPhone('+255765908208'), 'Mpesa');
  });

  test('detects Tigo, Airtel, and Halopesa prefixes', () {
    expect(azamPayProviderForPhone('0712345678'), 'Tigo');
    expect(azamPayProviderForPhone('0782345678'), 'Airtel');
    expect(azamPayProviderForPhone('0622345678'), 'Halopesa');
  });

  test('detects the designated test numbers and the 077 range', () {
    expect(azamPayProviderForPhone('0758422100'), 'Mpesa');
    expect(azamPayProviderForPhone('0653422101'), 'Tigo');
    expect(azamPayProviderForPhone('255653422101'), 'Tigo');
    expect(azamPayProviderForPhone('0771234567'), 'Tigo');
    expect(azamPayProviderForPhone('0731234567'), isNull);
    expect(azamPayProviderForPhone('07'), isNull);
  });

  test('covers every mapped prefix, same table as the server', () {
    const expected = {
      'Mpesa': ['072', '074', '075', '076', '079'],
      'Tigo': ['065', '067', '070', '071', '077'],
      'Airtel': ['066', '068', '069', '078'],
      'Halopesa': ['061', '062', '063'],
    };
    expected.forEach((provider, prefixes) {
      for (final prefix in prefixes) {
        final local = '${prefix}1234567';
        expect(azamPayProviderForPhone(local), provider, reason: local);
        expect(
          azamPayProviderForPhone('+255${local.substring(1)}'),
          provider,
          reason: local,
        );
        expect(
          azamPayProviderForPhone(local.substring(1)),
          provider,
          reason: local,
        );
      }
    });
    final all = expected.values.expand((p) => p).toList()..sort();
    expect(azamPayProviderByPrefix.keys.toList()..sort(), all);
  });

  test('leaves unsupported prefixes to the user', () {
    for (final prefix in ['060', '064', '073']) {
      expect(azamPayProviderForPhone('${prefix}1234567'), isNull,
          reason: prefix);
    }
    expect(resolveAzamPayProvider('0731234567', 'Mpesa'), 'Mpesa');
    expect(resolveAzamPayProvider('0731234567', 'Azampesa'), 'Azampesa');
  });

  test('066 is sent as Airtel whatever was selected', () {
    expect(azamPayProviderForPhone('0661234567'), 'Airtel');
    expect(resolveAzamPayProvider('0661234567', 'Mpesa'), 'Airtel');
    expect(resolveAzamPayProvider('0661234567', 'Azampesa'), 'Azampesa');
  });

  test('new prefixes override a stale selection', () {
    expect(resolveAzamPayProvider('0721234567', 'Tigo'), 'Mpesa');
    expect(resolveAzamPayProvider('0791234567', 'Tigo'), 'Mpesa');
    expect(resolveAzamPayProvider('0701234567', 'Mpesa'), 'Tigo');
    expect(resolveAzamPayProvider('0631234567', 'Tigo'), 'Halopesa');
  });

  test('resolveAzamPayProvider keeps an explicit Azampesa choice', () {
    expect(resolveAzamPayProvider('0758422100', 'Azampesa'), 'Azampesa');
    expect(resolveAzamPayProvider('0653422101', 'Azampesa'), 'Azampesa');
    expect(resolveAzamPayProvider('0758422100', ' azampesa '), 'Azampesa');
    expect(isAzampesaChoice('Azampesa'), isTrue);
    expect(isAzampesaChoice('Mpesa'), isFalse);
    expect(isAzampesaChoice(null), isFalse);
  });

  test('resolveAzamPayProvider lets the prefix override other choices', () {
    expect(resolveAzamPayProvider('0758422100', 'Tigo'), 'Mpesa');
    expect(resolveAzamPayProvider('0653422101', 'Mpesa'), 'Tigo');
    expect(resolveAzamPayProvider('0771234567', 'Airtel'), 'Tigo');
    // Unknown prefix: the user's selection is all there is.
    expect(resolveAzamPayProvider('0731234567', 'Airtel'), 'Airtel');
  });

  test('normalizes phone to local 07 format', () {
    expect(normalizeAzamPayPhone('255765908208'), '0765908208');
    expect(isValidAzamPayPhone('0765908208'), isTrue);
    expect(isValidAzamPayPhone('765'), isFalse);
  });
}
