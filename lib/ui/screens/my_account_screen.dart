import 'dart:convert';
import 'package:flutter/material.dart';
import 'package:get/get.dart';
import 'package:http/http.dart' as http;
import '../../controllers/business_controller.dart';
import '../../controllers/profile_controller.dart';
import '../../utils/azampay_provider.dart';
import '../../utils/constants.dart';

class AccountScreen extends StatefulWidget {
  const AccountScreen({Key? key}) : super(key: key);

  @override
  _AccountScreenState createState() => _AccountScreenState();
}

class _AccountScreenState extends State<AccountScreen> {
  String selectedProvider = 'Mpesa';
  String accountNumber = '';
  String selectedPackage = '';
  String selectedDurationSeconds = '';
  String selectedPrice = '';
  bool isLoading = false;
  final BusinessController _businessController = Get.find();
  final ProfileController _profileController = Get.find();

  void _onPhoneChanged(String value) {
    accountNumber = value;
    setState(() {
      // Follow the number's network, but keep an explicit Azampesa choice.
      selectedProvider = resolveAzamPayProvider(value, selectedProvider);
    });
  }

  String _paymentEmail() {
    final fromBusiness =
        (_businessController.business['email'] ?? '').toString().trim();
    if (fromBusiness.isNotEmpty) return fromBusiness;
    return (_profileController.user['email'] ?? '').toString().trim();
  }

  @override
  Widget build(BuildContext context) {
    return Scaffold(
      appBar: AppBar(
        title: Text('Payment'.tr),
        elevation: 0,
      ),
      body: SingleChildScrollView(
        child: Padding(
          padding: const EdgeInsets.symmetric(horizontal: 34, vertical: 18.0),
          child: Column(
            children: [
              Center(
                child: Image.asset(
                  'assets/images/hesabu_mauzo_logo.png',
                  height: 88,
                  fit: BoxFit.contain,
                ),
              ),
              const SizedBox(height: 12),
              SizedBox(
                width: 200,
                child: Text(
                  'Nunua kifurushi kulingana na matumizi yako.',
                  textAlign: TextAlign.center,
                  style: bodyText(
                    Theme.of(context).textTheme.bodyMedium!.color,
                  ),
                ),
              ),
              const SizedBox(height: 30),

              DropdownButtonFormField<String>(
                decoration: const InputDecoration(
                  labelText: 'Chagua Mtandao',
                  border: OutlineInputBorder(),
                ),
                value: selectedProvider,
                items: ['Mpesa', 'Tigo', 'Halopesa', 'Airtel', 'Azampesa']
                    .map((provider) => DropdownMenuItem(
                          value: provider,
                          child: Text(provider),
                        ))
                    .toList(),
                onChanged: (value) {
                  setState(() {
                    selectedProvider = value!;
                  });
                },
              ),
              const SizedBox(height: 16),

              TextField(
                decoration: const InputDecoration(
                  labelText: 'Namba ya Simu (mfano: 0765908208)',
                  border: OutlineInputBorder(),
                ),
                keyboardType: TextInputType.phone,
                onChanged: _onPhoneChanged,
              ),
              const SizedBox(height: 16),

              DropdownButtonFormField<String>(
                decoration: const InputDecoration(
                  labelText: 'Chagua Kifurushi',
                  border: OutlineInputBorder(),
                ),
                value: selectedPackage.isEmpty ? null : selectedPackage,
                items: [
                  {
                    'label': 'Siku - 1000 TSH',
                    'seconds': '86400',
                    'price': '1000'
                  },
                  {
                    'label': 'Wiki - 5000 TSH',
                    'seconds': '604800',
                    'price': '5000'
                  },
                  {
                    'label': 'Mwezi - 18000 TSH',
                    'seconds': '2592000',
                    'price': '18000'
                  },
                ].map((pkg) {
                  return DropdownMenuItem<String>(
                    value: pkg['label'],
                    child: Text(pkg['label']!),
                    onTap: () {
                      selectedDurationSeconds = pkg['seconds']!;
                      selectedPrice = pkg['price']!;
                    },
                  );
                }).toList(),
                onChanged: (value) {
                  setState(() {
                    selectedPackage = value!;
                  });
                },
              ),
              const SizedBox(height: 30),

              ElevatedButton(
                onPressed: isLoading
                    ? null
                    : () {
                        if (accountNumber.isEmpty ||
                            selectedPrice.isEmpty ||
                            selectedDurationSeconds.isEmpty) {
                          errorSnackbar('Tafadhali jaza taarifa zote.');
                          return;
                        }
                        makeCheckoutRequest();
                      },
                style: ElevatedButton.styleFrom(
                  backgroundColor: primaryColor,
                  padding:
                      const EdgeInsets.symmetric(vertical: 14, horizontal: 24),
                  textStyle: const TextStyle(fontSize: 16),
                ),
                child: isLoading
                    ? const SizedBox(
                        width: 22,
                        height: 22,
                        child: CircularProgressIndicator(strokeWidth: 2),
                      )
                    : const Text('Nunua Vocha'),
              ),
            ],
          ),
        ),
      ),
    );
  }

  Future<void> makeCheckoutRequest() async {
    final email = _paymentEmail();
    final phone = normalizeAzamPayPhone(accountNumber);
    final provider = resolveAzamPayProvider(phone, selectedProvider);
    final businessId =
        (_businessController.businessId.value.isNotEmpty
                ? _businessController.businessId.value
                : (_businessController.business['id'] ?? '').toString())
            .trim();

    if (email.isEmpty) {
      errorSnackbar(
        'Business email is missing. Update account email, then try again.',
      );
      return;
    }
    if (!isValidAzamPayPhone(phone)) {
      errorSnackbar('Enter a valid phone number, e.g. 0765908208');
      return;
    }
    if (provider != selectedProvider) {
      setState(() => selectedProvider = provider);
    }

    setState(() => isLoading = true);
    try {
      final response = await http.post(
        Uri.parse(
          'https://us-central1-hesabumauzo.cloudfunctions.net/makePayment',
        ),
        headers: {'Content-Type': 'application/json'},
        body: jsonEncode({
          'phone': phone,
          'provider': provider,
          'amount': selectedPrice,
          'durationSeconds': selectedDurationSeconds,
          'email': email,
          if (businessId.isNotEmpty) 'businessId': businessId,
        }),
      );

      final data = jsonDecode(response.body);
      if (response.statusCode == 200 && data['success'] == true) {
        successSnackbar('Malipo yameanza. Weka namba ya siri kuthibitisha'.tr);
      } else {
        errorSnackbar(
          data['message']?.toString() ?? 'Malipo hayakufanikiwa.',
        );
      }
    } catch (e) {
      errorSnackbar('Hitilafu wakati wa kutuma malipo.');
    } finally {
      if (mounted) setState(() => isLoading = false);
    }
  }
}
