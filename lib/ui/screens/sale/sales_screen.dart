import 'dart:async';
import 'package:flutter/foundation.dart';
import 'package:flutter/cupertino.dart';
import 'package:flutter/material.dart';
import 'package:get/get.dart';
import 'package:intl/intl.dart';
import 'package:mauzo/controllers/cart_controller.dart';
import 'package:mauzo/controllers/client_controller.dart';
import 'package:mauzo/controllers/employee_controller.dart';
import 'package:mauzo/controllers/product_controller.dart';
import 'package:mauzo/controllers/business_controller.dart';
import 'package:mauzo/models/client_model.dart';
import 'package:mauzo/ui/screens/cart_screen.dart';
import 'package:mauzo/utils/preferences.dart';
import 'package:mauzo/ui/widgets/dashed_seperator.dart';
import 'package:share_plus/share_plus.dart';
import 'package:sticky_headers/sticky_headers/widget.dart';
import '../../../controllers/profile_controller.dart';
import '../../../controllers/sale_controller.dart';
import '../../../models/product_model.dart';
import '../../../models/sale_model.dart';
import '../../../utils/constants.dart';
import '../../../utils/sale_line_quantity.dart';
import '../../../utils/receipt_footer.dart';
import '../../widgets/buttons/primary_button.dart';
import '../../widgets/buttons/secondary_button.dart';
import 'dart:io';
import 'package:pdf/pdf.dart';
import 'package:pdf/widgets.dart' show Document;
import 'package:printing/printing.dart';
import 'package:path_provider/path_provider.dart';
import '../../widgets/printer_selection_dialog.dart';
import '../../../services/thermal_printer_service.dart';
import '../../../services/delivery_note_service.dart';
import '../../../services/sms_reminder_service.dart';
import '../../../utils/download_helper.dart';
import '../../../utils/sms_phone.dart';
import '../../../utils/sms_settings.dart';
import '../../widgets/dialogs/sms_recipient_dialog.dart';

import 'edit_sale_screen2.dart';

class SalesScreen extends StatefulWidget {
  const SalesScreen({Key? key}) : super(key: key);

  @override
  State<SalesScreen> createState() => _SalesScreenState();
}

class _SalesScreenState extends State<SalesScreen> {
  final SaleController _saleController = Get.find();
  final ClientController _clientController = Get.find();
  final ProductController _productController = Get.find();
  final CartController _cartController = Get.find();
  final BusinessController _businessController = Get.find();
  final ProfileController _profileController = Get.find();
  late final ThermalPrinterService _thermalPrinter;

  @override
  void initState() {
    // Initialize or get existing thermal printer service
    if (!Get.isRegistered<ThermalPrinterService>()) {
      Get.put(ThermalPrinterService());
    }
    _thermalPrinter = Get.find<ThermalPrinterService>();
    
    // Always open on sales since last reset — avoid loading / showing all history.
    Timer.run(() {
      _saleController.ensureDefaultPeriodOnOpen();
    });

    super.initState();
  }

  @override
  void dispose() {
    super.dispose();
    Timer.run(() {
      // Clear date range to use default reset time loading
      _saleController.clearSelectedDateRange();
      _saleController.filterClients.value = [];
      _saleController.filterEmployee.value = [];
      _saleController.setSaleType('All');
    });
  }

  String _employeeFilterChipLabel() {
    final ids = _saleController.filterEmployee;
    if (ids.isEmpty) return 'all_employees'.tr;
    if (ids.length == 1) {
      final id = ids.first;
      final fromSales = _saleController.sales.where((s) => s.employeeId == id);
      if (fromSales.isNotEmpty && fromSales.first.employeeName.trim().isNotEmpty) {
        return fromSales.first.employeeName;
      }
      if (Get.isRegistered<EmployeeController>()) {
        final emp = Get.find<EmployeeController>().getEmployee(id);
        if (emp.name.trim().isNotEmpty) return emp.name;
      }
      return '1 ${'employee'.tr.toLowerCase()}';
    }
    return '${ids.length} ${'Employees'.tr.toLowerCase()}';
  }

  @override
  Widget build(BuildContext context) {
    final bool canMakeSales = _profileController.hasPermission('make_sales');

    return Scaffold(
      backgroundColor: Preferences.getTheme()
          ? Theme.of(context).scaffoldBackgroundColor
          : const Color(0xFFE5E5E5),
      floatingActionButton: canMakeSales ? FloatingActionButton(
        onPressed: () {
          Navigator.pushNamed(context, '/sale/add');
        },
        child: const Icon(Icons.add),
      ) : null,
      appBar: AppBar(
        title: Text(
          'all_sales'.tr,
          style: TextStyle(color: Colors.black),
        ),
        backgroundColor: Colors.white,
        elevation: 0,
        iconTheme: IconThemeData(color: Colors.black),
        actions: [
          if(canMakeSales)
            IconButton(
              icon: Image.asset(
                'assets/images/excel.png',
                width: 24,
                height: 24,
              ),
              onPressed: () {
                _saleController.generateExcelFromSales();
              },
            ),
        ],
      ),
      body: Obx(
            () => Column(
          children: [
            Container(
              height: 8,
              color: Preferences.getTheme()
                  ? Theme.of(context).scaffoldBackgroundColor
                  : whiteColor,
            ),
            Container(
              color: Preferences.getTheme()
                  ? Theme.of(context).scaffoldBackgroundColor
                  : whiteColor,
              height: 40,
              child: ListView(
                padding: const EdgeInsets.symmetric(horizontal: 16.0),
                scrollDirection: Axis.horizontal,
                children: [
                  (_saleController.sales.length !=
                          _saleController.filteredSales.length ||
                          _saleController.filterEmployee.isNotEmpty ||
                          _saleController.filterClients.isNotEmpty ||
                          _saleController.hasCustomDateRange ||
                          _saleController.saleType.value != 'All')
                      ? Row(
                    children: [
                      GestureDetector(
                        onTap: () {
                          _saleController.filterClients.value = [];
                          _saleController.filterEmployee.value = [];
                          _saleController.setSaleType('All');
                          _saleController.clearSelectedDateRange();
                          _saleController.filterSales();
                        },
                        child: Container(
                          padding: const EdgeInsets.symmetric(
                              horizontal: 10, vertical: 8),
                          decoration: BoxDecoration(
                            borderRadius: BorderRadius.circular(4),
                            border: Border.all(
                              color: Preferences.getTheme()
                                  ? mediumGrayColor
                                  : borderColor,
                              width: 1,
                            ),
                          ),
                          child: Icon(
                            Icons.cancel,
                            color: Preferences.getTheme()
                                ? lightGrayColor
                                : iconGrayColor,
                          ),
                        ),
                      ),
                      const SizedBox(width: 8),
                    ],
                  )
                      : Container(),
                  GestureDetector(
                    onTap: () {
                      showDateRangePicker(
                        context: context,
                        firstDate: DateTime(1900),
                        lastDate: DateTime.now(),
                        initialDateRange: _saleController.effectiveDateRange,
                      ).then((DateTimeRange? value) {
                        if (value != null) {
                          setState(() {
                            _saleController.setSelectedDateRange(value);
                          });
                          successSnackbar(
                              "${'date'.tr}: ${_saleController.dateRangeChipLabel}");
                        }
                      });
                    },
                    child: Container(
                      padding: const EdgeInsets.symmetric(
                          horizontal: 10, vertical: 8),
                      decoration: BoxDecoration(
                        borderRadius: BorderRadius.circular(4),
                        border: Border.all(
                          color: Preferences.getTheme()
                              ? mediumGrayColor
                              : borderColor,
                          width: 1,
                        ),
                      ),
                      child: Row(
                        mainAxisAlignment: MainAxisAlignment.spaceAround,
                        children: [
                          Text(
                            _saleController.dateRangeChipLabel,
                            style: bodyText(
                              Theme.of(context).textTheme.bodyMedium!.color,
                            ),
                          ),
                          const Icon(
                            Icons.expand_more,
                            color: iconGrayColor,
                          ),
                        ],
                      ),
                    ),
                  ),
                  const SizedBox(width: 8),
                  GestureDetector(
                    onTap: () {
                      showModalBottomSheet(
                        shape: const RoundedRectangleBorder(
                          borderRadius: BorderRadius.only(
                            topLeft: Radius.circular(4),
                            topRight: Radius.circular(4),
                          ),
                        ),
                        isScrollControlled: true,
                        context: context,
                        builder: (context) {
                          return const SelectEmployeesBottomSheet();
                        },
                      );
                    },
                    child: Container(
                      padding: const EdgeInsets.symmetric(
                          horizontal: 10, vertical: 8),
                      decoration: BoxDecoration(
                        borderRadius: BorderRadius.circular(4),
                        border: Border.all(
                          color: Preferences.getTheme()
                              ? mediumGrayColor
                              : borderColor,
                          width: 1,
                        ),
                      ),
                      child: Row(
                        mainAxisAlignment: MainAxisAlignment.spaceAround,
                        children: [
                          Text(
                            _employeeFilterChipLabel(),
                            style: bodyText(
                              Theme.of(context).textTheme.bodyMedium!.color,
                            ),
                          ),
                          const Icon(
                            Icons.expand_more,
                            color: iconGrayColor,
                          ),
                        ],
                      ),
                    ),
                  ),
                  const SizedBox(width: 8),
                  GestureDetector(
                    onTap: () {
                      showModalBottomSheet(
                        shape: const RoundedRectangleBorder(
                          borderRadius: BorderRadius.only(
                            topLeft: Radius.circular(4),
                            topRight: Radius.circular(4),
                          ),
                        ),
                        isScrollControlled: true,
                        context: context,
                        builder: (context) {
                          return const SelectClientsBottomSheet();
                        },
                      );
                    },
                    child: Container(
                      padding: const EdgeInsets.symmetric(
                          horizontal: 10, vertical: 8),
                      decoration: BoxDecoration(
                        borderRadius: BorderRadius.circular(4),
                        border: Border.all(
                          color: Preferences.getTheme()
                              ? mediumGrayColor
                              : borderColor,
                          width: 1,
                        ),
                      ),
                      child: Row(
                        mainAxisAlignment: MainAxisAlignment.spaceAround,
                        children: [
                          Text(
                            _saleController.filterClients.length ==
                                _clientController.clients.length ||
                                _saleController.filterClients.isEmpty
                                ? 'all_clients'.tr
                                : _saleController.filterClients.length == 1
                                ? '${_saleController.filterClients.length} ${'client'.tr.toLowerCase()}'
                                : '${_saleController.filterClients.length} ${'clients'.tr.toLowerCase()}',
                            style: bodyText(
                              Theme.of(context).textTheme.bodyMedium!.color,
                            ),
                          ),
                          const Icon(
                            Icons.expand_more,
                            color: iconGrayColor,
                          ),
                        ],
                      ),
                    ),
                  ),
                  const SizedBox(width: 8),
                  GestureDetector(
                    onTap: () {
                      showDialog(
                        context: context,
                        builder: (context) => AlertDialog(
                          title: Text('payment'.tr),
                          contentPadding: const EdgeInsets.all(16),
                          content: Column(
                            mainAxisSize: MainAxisSize.min,
                            crossAxisAlignment: CrossAxisAlignment.start,
                            children: [
                              RadioListTile(
                                contentPadding: EdgeInsets.zero,
                                value: 'All',
                                title: Text("all".tr),
                                groupValue: _saleController.saleType.value,
                                activeColor: Preferences.getTheme()
                                    ? primaryLightColor
                                    : primaryColor,
                                onChanged: (String? value) {
                                  _saleController.setSaleType(value!);
                                  Navigator.pop(context);
                                },
                              ),
                              RadioListTile(
                                contentPadding: EdgeInsets.zero,
                                value: 'Debt',
                                title: Text("debt".tr),
                                groupValue: _saleController.saleType.value,
                                activeColor: Preferences.getTheme()
                                    ? primaryLightColor
                                    : primaryColor,
                                onChanged: (String? value) {
                                  _saleController.setSaleType(value!);
                                  Navigator.pop(context);
                                },
                              )
                            ],
                          ),
                        ),
                      );
                    },
                    child: Container(
                      padding: const EdgeInsets.symmetric(
                          horizontal: 10, vertical: 8),
                      decoration: BoxDecoration(
                        borderRadius: BorderRadius.circular(4),
                        border: Border.all(
                          color: Preferences.getTheme()
                              ? mediumGrayColor
                              : borderColor,
                          width: 1,
                        ),
                      ),
                      child: Row(
                        mainAxisAlignment: MainAxisAlignment.spaceAround,
                        children: [
                          Text(
                            _saleController.saleType.value == 'All'
                                ? 'all_sales'.tr
                                : 'debt'.tr,
                            style: bodyText(
                              Theme.of(context).textTheme.bodyMedium!.color,
                            ),
                          ),
                          const Icon(
                            Icons.expand_more,
                            color: iconGrayColor,
                          ),
                        ],
                      ),
                    ),
                  ),
                ],
              ),
            ),
            Container(
              height: 8,
              color: Preferences.getTheme()
                  ? Theme.of(context).scaffoldBackgroundColor
                  : whiteColor,
            ),
            if (_saleController.filteredSales.isNotEmpty &&
                (canMakeSales ||
                    _businessController.business['allowSalesView'] == true))
              Container(
                width: double.infinity,
                color: Preferences.getTheme()
                    ? Theme.of(context).scaffoldBackgroundColor
                    : whiteColor,
                padding:
                    const EdgeInsets.symmetric(horizontal: 16, vertical: 10),
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    Text(
                      '${'TOTAL SALES:'.tr} ${formatCurrency(
                        _saleController.getFilteredTotalSalesAmount(),
                        _businessController.business['mainCurrency'],
                      )}',
                      style: h6(
                        Theme.of(context).textTheme.bodyLarge!.color,
                      ),
                    ),
                    const SizedBox(height: 4),
                    Row(
                      children: [
                        Expanded(
                          child: Text(
                            '${'paid'.tr}: ${formatCurrency(
                              _saleController.getFilteredTotalPaymentsAmount(),
                              _businessController.business['mainCurrency'],
                            )}',
                            style: bodyText(greenColor),
                          ),
                        ),
                        if (_saleController.getFilteredTotalUnpaidAmount() >
                            0.01)
                          Text(
                            '${'debt'.tr}: ${formatCurrency(
                              _saleController.getFilteredTotalUnpaidAmount(),
                              _businessController.business['mainCurrency'],
                            )}',
                            style: bodyText(warningColor),
                          ),
                      ],
                    ),
                  ],
                ),
              ),
            if (_saleController.filteredSales.isNotEmpty &&
                (canMakeSales ||
                    _businessController.business['allowSalesView'] == true))
              Container(
                height: 8,
                color: Preferences.getTheme()
                    ? Theme.of(context).scaffoldBackgroundColor
                    : whiteColor,
              ),
            Expanded(
              child: _saleController.getDatesCount() == 0
                  ? Center(
                child: Text(
                  'not_found'.tr,
                  style: bodyText(textPlaceholderColor),
                ),
              )
                  : ListView.builder(
                padding: const EdgeInsets.only(bottom: 40),
                itemCount: _saleController.getDatesCount(),
                itemBuilder: (context, index) {
                  List<Map<String, dynamic>> salesByDate = [];

                  for (var i = 0; i < _saleController.dates.length; i++) {
                    salesByDate.add({
                      'date': _saleController.dates[i],
                      'sales': _saleController
                          .getSalesByDate(_saleController.dates[i]),
                    });
                  }

                  // Skip if sales list is empty (after deletion)
                  if (salesByDate[index]['sales'].isEmpty) {
                    return SizedBox.shrink();
                  }

                  return StickyHeader(
                    header: Container(
                      padding: const EdgeInsets.symmetric(horizontal: 16),
                      width: double.maxFinite,
                      height: 48,
                      color: (canMakeSales || _businessController.business['allowSalesView'])
                          ? const Color(0xFFFFEA9F)
                          : const Color(0xFFE5E5E5),
                      child: Row(
                        children: [
                          if(canMakeSales || _businessController.business['allowSalesView'])
                            Text(
                              DateFormat("dd.MM.yyyy", 'en_US').format(
                                  salesByDate[index]['sales'][0]
                                      .date
                                      .toDate()),
                              style: h5(textDarkColor),
                            ),
                          const Spacer(),
                          if(canMakeSales || _businessController.business['allowSalesView'])
                            Text(
                              '${'total'.tr}: ${formatCurrency(_saleController.getTotalSalesByDate(
                                salesByDate[index]['date'],
                              ), _businessController.business['mainCurrency'])}',
                              style: const TextStyle(
                                fontSize: 18,
                                fontWeight: FontWeight.w600,
                                color: textPlaceholderColor,
                              ),
                            ),
                        ],
                      ),
                    ),
                    content: Container(
                      padding: const EdgeInsets.only(top: 20, bottom: 10),
                      child: Column(
                        children: List.from(
                          salesByDate[index]['sales'].map(
                                (sale) {
                              final client =
                                  _clientController.resolveClientForSale(sale);
                              final time = sale.date.toDate();

                              // Payment method labels (built-in + custom from BusinessController)
                              final String methodsText = (() {
                                if (sale.payments.isEmpty) return '';
                                final labels = <String>{};
                                for (final p in sale.payments) {
                                  final String method =
                                      (p['method'] ?? 'cash').toString();
                                  labels.add(_businessController
                                      .paymentMethodLabelForValue(method));
                                }
                                return labels.join(', ');
                              })();

                              return Container(
                                color: Preferences.getTheme()
                                    ? mediumGrayColor
                                    : whiteColor,
                                padding: const EdgeInsets.symmetric(
                                    horizontal: 12, vertical: 16),
                                margin: const EdgeInsets.only(
                                    left: 16, right: 16, bottom: 10),
                                child: Column(
                                  crossAxisAlignment: CrossAxisAlignment.start,
                                  children: [
                                    Row(
                                      children: [
                                        Text(
                                          '${'reciept'.tr}: ${DateFormat("hh:mm a", 'en_US').format(time)}',
                                          style: h6(
                                            Theme.of(context)
                                                .textTheme
                                                .bodyLarge!
                                                .color,
                                          ),
                                        ),
                                        const Spacer(),
                                        if (sale.saleRecordsPricingMode)
                                          Padding(
                                            padding: const EdgeInsets.only(right: 8),
                                            child: Container(
                                              padding: const EdgeInsets.symmetric(
                                                  horizontal: 8, vertical: 4),
                                              decoration: BoxDecoration(
                                                borderRadius:
                                                    BorderRadius.circular(4),
                                                border: Border.all(
                                                  color: sale.saleWasWholesale
                                                      ? primaryColor
                                                      : iconGrayColor,
                                                  width: 1,
                                                ),
                                                color: sale.saleWasWholesale
                                                    ? (Preferences.getTheme()
                                                        ? primaryColor
                                                            .withOpacity(0.2)
                                                        : primaryUltraLightColor)
                                                    : Colors.transparent,
                                              ),
                                              child: Text(
                                                sale.saleWasWholesale
                                                    ? 'wholesale_price_short'
                                                        .tr
                                                    : 'retail_price_short'.tr,
                                                style: TextStyle(
                                                  fontSize: 12,
                                                  fontWeight: FontWeight.w600,
                                                  color: Theme.of(context)
                                                      .textTheme
                                                      .bodyMedium
                                                      ?.color,
                                                ),
                                              ),
                                            ),
                                          ),
                                        Builder(
                                          builder: (context) {
                                            final canEditDelete = (_profileController.hasPermission('edit_sales') ||
                                                    _profileController.hasPermission('delete_sales')) &&
                                                sale.debt == 0.0 &&
                                                sale.products.isNotEmpty &&
                                                sale.payment != 0.0;
                                            final canDeliveryNote = sale.products.isNotEmpty;
                                            final canSms = _canSendSaleReceiptSms &&
                                                sale.products.isNotEmpty;
                                            if (!canEditDelete && !canDeliveryNote && !canSms) {
                                              return const SizedBox.shrink();
                                            }
                                            return PopupMenuButton<String>(
                                              child: Icon(
                                                Icons.more_vert,
                                                color: Preferences.getTheme()
                                                    ? primaryLightColor
                                                    : primaryColor,
                                                size: 24,
                                              ),
                                              onSelected: (value) {
                                                if (value == 'Delete') {
                                                  _saleController.deleteSale(sale);
                                                } else if (value == 'Edit') {
                                                  editInvoice(sale, client, context, time);
                                                } else if (value == 'DeliveryNote') {
                                                  printDeliveryNote(sale, client);
                                                } else if (value == 'SaleReceiptSms') {
                                                  sendSaleReceiptSms(sale, client);
                                                }
                                              },
                                              itemBuilder: (BuildContext context) =>
                                                  <PopupMenuEntry<String>>[
                                                if (canEditDelete &&
                                                    _profileController.hasPermission('edit_sales'))
                                                  PopupMenuItem<String>(
                                                    value: 'Edit',
                                                    child: Text(
                                                      'edit'.tr,
                                                      style: bodyText(
                                                        Theme.of(context)
                                                            .textTheme
                                                            .bodyLarge
                                                            ?.color,
                                                      ),
                                                    ),
                                                  ),
                                                if (canEditDelete &&
                                                    _profileController.hasPermission('delete_sales'))
                                                  PopupMenuItem<String>(
                                                    value: 'Delete',
                                                    child: Text(
                                                      'delete'.tr,
                                                      style: bodyText(redColor),
                                                    ),
                                                  ),
                                                if (canDeliveryNote)
                                                  PopupMenuItem<String>(
                                                    value: 'DeliveryNote',
                                                    child: Text(
                                                      'delivery_note'.tr,
                                                      style: bodyText(
                                                        Theme.of(context)
                                                            .textTheme
                                                            .bodyLarge
                                                            ?.color,
                                                      ),
                                                    ),
                                                  ),
                                                if (canSms)
                                                  PopupMenuItem<String>(
                                                    value: 'SaleReceiptSms',
                                                    child: Text(
                                                      'sms_send_sale_receipt'.tr,
                                                      style: bodyText(
                                                        Theme.of(context)
                                                            .textTheme
                                                            .bodyLarge
                                                            ?.color,
                                                      ),
                                                    ),
                                                  ),
                                              ],
                                            );
                                          },
                                        ),
                                      ],
                                    ),
                                    const SizedBox(height: 8),
                                    Row(
                                      children: [
                                        const Icon(
                                          Icons.account_circle,
                                          color: iconGrayColor,
                                          size: 28,
                                        ),
                                        const SizedBox(width: 8),
                                        Text(
                                          client.name.isNotEmpty
                                              ? client.name
                                              : sale.clientname,
                                          style: bodyText(
                                              Theme.of(context)
                                                  .textTheme
                                                  .bodyMedium!
                                                  .color),
                                        ),
                                      ],
                                    ),
                                    if (sale.products.isNotEmpty) ...[
                                      const SizedBox(height: 12),
                                      const DashedSeperator(),
                                      const SizedBox(height: 12),
                                      for (var i = 0; i < sale.products.length; i++)
                                        Builder(
                                          builder: (context) {
                                            final lineMap =
                                                Map<String, dynamic>.from(
                                              sale.products[i] as Map,
                                            );
                                            final unitPrice =
                                                (lineMap['price'] is int)
                                                    ? (lineMap['price'] as int)
                                                        .toDouble()
                                                    : (lineMap['price'] as num?)
                                                            ?.toDouble() ??
                                                        0.0;
                                            final lineTotal =
                                                saleLineDisplayQuantity(
                                                        lineMap) *
                                                    unitPrice;
                                            final qtyPriceText =
                                                '${saleLineQuantityWithUomLabel(lineMap)} * ${formatCurrency(
                                              unitPrice,
                                              _businessController
                                                  .business['mainCurrency'],
                                            )}';
                                            return Container(
                                              margin: const EdgeInsets.only(
                                                  bottom: 12),
                                              child: Row(
                                                crossAxisAlignment:
                                                    CrossAxisAlignment.start,
                                                children: [
                                                  Expanded(
                                                    child: Column(
                                                      crossAxisAlignment:
                                                          CrossAxisAlignment
                                                              .start,
                                                      children: [
                                                        Text(
                                                          lineMap['name']
                                                                  ?.toString() ??
                                                              '',
                                                          style: bodyText(
                                                            Theme.of(context)
                                                                .textTheme
                                                                .bodyLarge!
                                                                .color,
                                                          ),
                                                        ),
                                                        const SizedBox(
                                                            height: 4),
                                                        Row(
                                                          mainAxisAlignment:
                                                              MainAxisAlignment
                                                                  .spaceBetween,
                                                          children: [
                                                            Expanded(
                                                              child: Text(
                                                                qtyPriceText,
                                                                style:
                                                                    TextStyle(
                                                                  fontSize:
                                                                      14,
                                                                  fontWeight:
                                                                      FontWeight
                                                                          .w400,
                                                                  color: Theme.of(
                                                                          context)
                                                                      .textTheme
                                                                      .bodyMedium!
                                                                      .color,
                                                                ),
                                                              ),
                                                            ),
                                                            Text(
                                                              formatCurrency(
                                                                lineTotal,
                                                                _businessController
                                                                        .business[
                                                                    'mainCurrency'],
                                                              ),
                                                              style: TextStyle(
                                                                fontSize: 14,
                                                                fontWeight:
                                                                    FontWeight
                                                                        .w400,
                                                                color: Theme.of(
                                                                        context)
                                                                    .textTheme
                                                                    .bodyMedium!
                                                                    .color,
                                                              ),
                                                            ),
                                                          ],
                                                        ),
                                                      ],
                                                    ),
                                                  ),
                                                ],
                                              ),
                                            );
                                          },
                                        ),
                                      const DashedSeperator(),
                                      const SizedBox(height: 12),
                                      Align(
                                        alignment: Alignment.centerLeft,
                                        child: Wrap(
                                          spacing: 8,
                                          runSpacing: 8,
                                          alignment: WrapAlignment.start,
                                          children: [
                                          ElevatedButton.icon(
                                            onPressed: () {
                                              _thermalPrint(sale, client);
                                            },
                                            icon: const Icon(Icons.print, size: 18),
                                            label: Text('print'.tr),
                                            style: ElevatedButton.styleFrom(
                                              padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 8),
                                            ),
                                          ),
                                          ElevatedButton.icon(
                                            onPressed: () {
                                              shareInvoice(sale, client);
                                            },
                                            icon: const Icon(Icons.share, size: 18),
                                            label: Text('share'.tr),
                                            style: ElevatedButton.styleFrom(
                                              padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 8),
                                            ),
                                          ),
                                        ],
                                        ),
                                      ),
                                    ],

                                    const SizedBox(height: 12),
                                    // Payment chips removed to reduce height; methods are shown inline with amount below
                                    SizedBox(
                                      width: double.infinity,
                                      child: Column(
                                        crossAxisAlignment: CrossAxisAlignment.end,
                                        children: [
                                          sale.price > 0
                                              ? Text(
                                            '${'total'.tr}: ${formatCurrency(
                                              (sale.price is int) ? (sale.price as int).toDouble() : sale.price,
                                              _businessController.business['mainCurrency']
                                            )}',
                                            style: h6(Theme.of(context).textTheme.bodyLarge!.color),
                                          )
                                              : Text(
                                            'Debt repayment'.tr,
                                            style: h6(Theme.of(context).textTheme.bodyLarge!.color),
                                          ),

                                          sale.discount > 0
                                              ? Text(
                                            '${'discount'.tr}: ${formatCurrency(
                                              (sale.discount is int) ? (sale.discount as int).toDouble() : sale.discount,
                                              _businessController.business['mainCurrency']
                                            )}',
                                            style: bodyText(Theme.of(context).textTheme.bodyMedium!.color),
                                          )
                                              : const SizedBox(),

                                          // Bottom summary row: payment methods on the left, amount/status on the right
                                          Row(
                                            mainAxisAlignment: MainAxisAlignment.spaceBetween,
                                            children: [
                                              Expanded(
                                                child: methodsText.isNotEmpty
                                                    ? Text(
                                                        methodsText,
                                                        style: bodyText(Theme.of(context).textTheme.bodyMedium!.color),
                                                        overflow: TextOverflow.ellipsis,
                                                      )
                                                    : const SizedBox(),
                                              ),
                                              sale.debt == 0
                                                  ? (sale.payment == sale.price
                                                      ? Text(
                                                          'paid'.tr,
                                                          style: bodyText(greenColor),
                                                        )
                                                      : sale.payment > 0
                                                          ? Text(
                                                              '${'paid'.tr}: ${formatCurrency(sale.payment, _businessController.business['mainCurrency'])}',
                                                              style: bodyText(greenColor),
                                                            )
                                                          : const SizedBox())
                                                  : Text(
                                                      '${'debt'.tr}: ${formatCurrency(sale.debt, _businessController.business['mainCurrency'])}',
                                                      style: bodyText(redColor),
                                                    ),
                                            ],
                                          ),

                                          sale.employeeId != null
                                              ? Text(
                                            '${'processed by'.tr}: ${sale.employeeName}',
                                            style: TextStyle(
                                              fontSize: 14,
                                              fontWeight: FontWeight.w400,
                                              color: Theme.of(context).textTheme.bodyMedium!.color,
                                            ),
                                          )
                                              : const SizedBox(),

                                          const SizedBox(height: 16),
                                        ],
                                      ),
                                    ),

                                  ],
                                ),
                              );
                            },
                          ),
                        ),
                      ),
                    ),
                  );
                },
              ),
            ),
          ],
        ),
      ),
    );
  }

  bool get _canSendSaleReceiptSms {
    final role = (_profileController.user['role'] ?? '').toString().toLowerCase();
    return role == 'owner' ||
        role == 'manager' ||
        _profileController.hasPermission('make_sales') ||
        _profileController.hasPermission('view_sales') ||
        _profileController.hasPermission('view_sales_own') ||
        _profileController.hasPermission('share_invoices') ||
        _profileController.hasPermission('print_invoices');
  }

  Document _saleReceiptPdf(Sale invoice, Client client) {
    return _thermalPrinter.buildSaleReceiptPdfDocument(
      sale: invoice,
      client: client,
      business: _businessController.business,
      employeeName: invoice.employeeName,
    );
  }

  Future<void> sendSaleReceiptSms(Sale sale, Client client) async {
    if (sale.products.isEmpty) {
      errorSnackbar('no_products_in_cart'.tr);
      return;
    }
    String? phone;
    if (client.id.isNotEmpty && isValidSmsPhone(client.phone)) {
      phone = client.phone;
    } else {
      phone = await showSmsPhoneOnlyDialog(
        context: context,
        title: 'sms_send_sale_receipt'.tr,
      );
      if (phone == null) return;
    }
    try {
      await SmsReminderService().sendBusinessSms(
        businessId: _businessController.businessId.value,
        type: 'sale_receipt',
        phone: phone,
        clientId: client.id.isNotEmpty ? client.id : null,
        clientName: client.name.isNotEmpty
            ? client.name
            : (sale.clientname.isNotEmpty ? sale.clientname : phone),
        referenceId: sale.id,
        amount: (sale.price is num) ? (sale.price as num).toDouble() : 0,
        payment: (sale.payment is num) ? (sale.payment as num).toDouble() : 0,
        debt: (sale.debt is num) ? (sale.debt as num).toDouble() : 0,
        lines: productLinesForSms(sale.products),
        lang: Get.locale?.languageCode == 'en' ? 'en' : 'sw',
      );
      successSnackbar('sms_sent_sale_receipt'.tr);
    } catch (e) {
      errorSnackbar(smsFunctionErrorMessage(e));
    }
  }

  Future<void> printInvoice(Sale invoice, Client client) async {
    final pdf = _saleReceiptPdf(invoice, client);
    await Printing.layoutPdf(
      name: 'Receipt',
      format: ThermalPrinterService.receiptPdfPageFormat,
      onLayout: (PdfPageFormat _) async => pdf.save(),
    );
  }

  /// Asks who is delivering the goods. Returns null if the user cancels.
  Future<String?> _askDeliveredBy() {
    final controller = TextEditingController();
    String? error;
    return showDialog<String>(
      context: context,
      builder: (dialogContext) => StatefulBuilder(
        builder: (context, setDialogState) => AlertDialog(
          title: Text('delivery_note'.tr),
          content: TextField(
            controller: controller,
            autofocus: true,
            textCapitalization: TextCapitalization.words,
            decoration: InputDecoration(
              labelText: 'delivered_by'.tr,
              errorText: error,
            ),
            onSubmitted: (_) {
              final name = controller.text.trim();
              if (name.isEmpty) {
                setDialogState(() => error = 'delivered_by_required'.tr);
              } else {
                Navigator.of(dialogContext).pop(name);
              }
            },
          ),
          actions: [
            TextButton(
              onPressed: () => Navigator.of(dialogContext).pop(),
              child: Text('cancel'.tr),
            ),
            ElevatedButton(
              onPressed: () {
                final name = controller.text.trim();
                if (name.isEmpty) {
                  setDialogState(() => error = 'delivered_by_required'.tr);
                } else {
                  Navigator.of(dialogContext).pop(name);
                }
              },
              child: Text('print'.tr),
            ),
          ],
        ),
      ),
    );
  }

  /// A4 delivery note (items and quantities only, no prices). Asks for the
  /// "Delivered by" name first; the delivery date is filled in automatically.
  Future<void> printDeliveryNote(Sale sale, Client client) async {
    try {
      final business = _businessController.business;
      final lines = deliveryNoteLinesFromProducts(sale.products);
      if (lines.isEmpty) {
        errorSnackbar('delivery_note_no_items'.tr);
        return;
      }
      final deliveredBy = await _askDeliveredBy();
      if (deliveredBy == null) return;
      final doc = buildDeliveryNotePdf(
        businessName: (business['name'] ?? '').toString(),
        businessPhone: (business['phone'] ?? '').toString(),
        businessTin: business['tin']?.toString(),
        date: sale.date.toDate(),
        clientName: client.name,
        clientPhone: client.phone,
        lines: lines,
        deliveredBy: deliveredBy,
        deliveredDate: DateTime.now(),
      );
      await Printing.layoutPdf(
        name:
            'Delivery_Note_${DateFormat('yyyyMMdd_HHmm').format(sale.date.toDate())}',
        format: PdfPageFormat.a4,
        onLayout: (PdfPageFormat _) async => doc.save(),
      );
    } catch (e) {
      errorSnackbar('Error generating PDF: $e');
    }
  }

  Future<void> shareInvoice(Sale invoice, Client client) async {
    final pdf = _saleReceiptPdf(invoice, client);

    try {
      final pdfBytes = await pdf.save();
      final fileName = 'Sales_Receipt_${DateFormat('yyyyMMdd_HHmmss').format(DateTime.now())}.pdf';
      
      if (DownloadHelper.isWeb) {
        // Web: Direct download using blob
        DownloadHelper.downloadFileWeb(pdfBytes, fileName);
        successSnackbar('PDF downloaded successfully!');
      } else {
        // Mobile: Save to file and share
        final directory = await getApplicationDocumentsDirectory();
        final filePath = "${directory.path}/$fileName";
        final file = File(filePath)
          ..createSync(recursive: true)
          ..writeAsBytesSync(pdfBytes);

        await Share.shareXFiles(
          [XFile(filePath)],
          text: 'Sales Receipt',
        );
      }
    } catch (e) {
      errorSnackbar('Error generating PDF: $e');
    }
  }

  Future<void> _thermalPrint(Sale sale, Client client) async {
    // Ask for printer when none selected (mobile + Windows Bluetooth).
    // Windows can also choose "Use Windows print dialog" in that sheet.
    if (_thermalPrinter.selectedPrinter.value == null) {
      await showDialog(
        context: context,
        builder: (context) => const PrinterSelectionDialog(),
      );
      if (_thermalPrinter.selectedPrinter.value == null) {
        return;
      }
    }

    await _thermalPrinter.printReceipt(
      sale: sale,
      client: client,
      business: _businessController.business,
      employeeName: sale.employeeName,
    );
  }

  void editInvoice(Sale sale, Client client, BuildContext context, time) {
    List<Product> products = [];

    for (final product in sale.products) {
      Product existingProduct = _productController.getProduct(product['id']);

      if (existingProduct.id == '') {
        print('⚠️ Product not found in _productController');
        products.add(
          Product(
            id: product['id'],
            name: product['name'],
            price: product['price'],
            buyingPrice: (product['buyingPrice'] ?? 0.0) is num 
                ? (product['buyingPrice'] as num).toDouble() 
                : 0.0,
            discount: product['discount'],
            quantity: (product['quantity'] as num).toDouble(),
            count: (product['quantity'] as num).toDouble(),
            code: '',
            owner: '',
          ),
        );
      } else {
        print('✅ Product found: ${existingProduct.name}');
        existingProduct.count = (product['quantity'] as num).toDouble();
        // Preserve historical buyingPrice from the sale, not current product buyingPrice
        existingProduct.buyingPrice = (product['buyingPrice'] ?? existingProduct.buyingPrice) is num
            ? ((product['buyingPrice'] ?? existingProduct.buyingPrice) as num).toDouble()
            : existingProduct.buyingPrice;
        products.add(existingProduct);
      }

      print('🔢 Product ID: ${product['id']}, Quantity from sale: ${product['quantity']}, BuyingPrice: ${product['buyingPrice']}');
    }

    _cartController.client = client;
    _cartController.setDiscount(sale.discount);
    _cartController.clearPayments();
    if (sale.payments.isNotEmpty) {
      for (final p in sale.payments) {
        final double amt = (p['amount'] is int)
            ? (p['amount'] as int).toDouble()
            : (p['amount'] as num?)?.toDouble() ?? 0.0;
        if (amt <= 0) continue;
        final String currency = (p['currency'] ?? _businessController.business['mainCurrency']).toString();
        final String method = (p['method'] ?? 'cash').toString();
        _cartController.addPayment(amt, currency, method: method);
      }
    } else if (sale.payment > 0) {
      _cartController.addPayment(
        (sale.payment is int) ? (sale.payment as int).toDouble() : sale.payment,
        _businessController.business['mainCurrency'],
      );
    }

    _cartController.setComment(sale.comment);
    _cartController.setProducts(products, sale.products);

    Navigator.push(
      context,
      CupertinoPageRoute(
        builder: (context) => EditSaleScreen2(
          sale: sale,
          title: ('${'sale'.tr} ${DateFormat("dd.MM.yyyy", 'en_US').format(time)} ${DateFormat("hh:mm a", 'en_US').format(time)}'),
        ),
      ),
    );
  }

  void editSale(Sale sale, Client client, BuildContext context, DateTime time) {
    List<Product> products = [];

    for (final product in sale.products) {
      Product existingProduct = _productController.getProduct(product['id']);

      if (existingProduct.id == '') {
        final lineQty = (product['quantity'] as num).toDouble();
        products.add(
          Product(
            id: product['id'],
            name: product['name'],
            price: product['price'],
            buyingPrice: (product['buyingPrice'] ?? 0.0) is num 
                ? (product['buyingPrice'] as num).toDouble() 
                : 0.0,
            discount: product['discount'],
            quantity: lineQty,
            count: lineQty,
            code: '',
            owner: '',
          ),
        );
      } else {
        final lineQty = (product['quantity'] as num).toDouble();
        existingProduct.quantity = lineQty;
        existingProduct.count = lineQty;
        // Preserve historical buyingPrice from the sale, not current product buyingPrice
        existingProduct.buyingPrice = (product['buyingPrice'] ?? existingProduct.buyingPrice) is num
            ? ((product['buyingPrice'] ?? existingProduct.buyingPrice) as num).toDouble()
            : existingProduct.buyingPrice;
        products.add(existingProduct);
      }
    }

    _cartController.client = client;

    _cartController.setDiscount(sale.discount);
    _cartController.clearPayments();
    if (sale.payments.isNotEmpty) {
      for (final p in sale.payments) {
        final double amt = (p['amount'] is int)
            ? (p['amount'] as int).toDouble()
            : (p['amount'] as num?)?.toDouble() ?? 0.0;
        if (amt <= 0) continue;
        final String currency = (p['currency'] ?? _businessController.business['mainCurrency']).toString();
        final String method = (p['method'] ?? 'cash').toString();
        _cartController.addPayment(amt, currency, method: method);
      }
    } else if (sale.payment > 0) {
      _cartController.addPayment(
        (sale.payment is int) ? (sale.payment as int).toDouble() : sale.payment,
        _businessController.business['mainCurrency'],
      );
    }

    _cartController.setComment(sale.comment);
    _cartController.setProducts(products, sale.products);

    Navigator.push(
      context,
      CupertinoPageRoute(
        builder: (context) => EditSaleScreen2(
          sale: sale,
          title:
          ('${'sale'.tr} ${DateFormat("dd.MM.yyyy", 'en_US').format(time)} ${DateFormat("hh:mm a", 'en_US').format(time)}'),
        ),
      ),
    );
  }
}

/// Builds employee id → name options from loaded employees and current sales.
List<MapEntry<String, String>> salesEmployeeFilterOptions(SaleController saleController) {
  final map = <String, String>{};
  if (Get.isRegistered<EmployeeController>()) {
    for (final e in Get.find<EmployeeController>().employees) {
      if (e.id.trim().isEmpty) continue;
      map[e.id] = e.name.trim().isNotEmpty ? e.name : e.id;
    }
  }
  for (final sale in saleController.sales) {
    if (sale.employeeId.trim().isEmpty) continue;
    map.putIfAbsent(
      sale.employeeId,
      () => sale.employeeName.trim().isNotEmpty
          ? sale.employeeName
          : sale.employeeId,
    );
  }
  final list = map.entries.toList()
    ..sort((a, b) => a.value.toLowerCase().compareTo(b.value.toLowerCase()));
  return list;
}

class SelectEmployeesBottomSheet extends StatefulWidget {
  const SelectEmployeesBottomSheet({Key? key}) : super(key: key);

  @override
  State<SelectEmployeesBottomSheet> createState() =>
      _SelectEmployeesBottomSheetState();
}

class _SelectEmployeesBottomSheetState extends State<SelectEmployeesBottomSheet> {
  List<String> localFilterEmployees = [];
  final SaleController _saleController = Get.find();

  @override
  void initState() {
    localFilterEmployees = [..._saleController.filterEmployee];
    super.initState();
  }

  @override
  Widget build(BuildContext context) {
    final options = salesEmployeeFilterOptions(_saleController);
    return SingleChildScrollView(
      child: Column(
        children: [
          Padding(
            padding: const EdgeInsets.all(20),
            child: Row(
              mainAxisAlignment: MainAxisAlignment.spaceBetween,
              children: [
                Text(
                  'Employees'.tr,
                  style: h5(Theme.of(context).textTheme.bodyLarge!.color),
                ),
                GestureDetector(
                  onTap: () {
                    Navigator.pop(context);
                  },
                  child: const Icon(
                    Icons.close,
                    color: iconGrayColor,
                  ),
                ),
              ],
            ),
          ),
          SizedBox(
            height: MediaQuery.of(context).size.height * 0.4,
            child: options.isEmpty
                ? Center(
                    child: Text(
                      'not_found'.tr,
                      style: bodyText(textPlaceholderColor),
                    ),
                  )
                : ShaderMask(
                    shaderCallback: (Rect rect) {
                      return const LinearGradient(
                        begin: Alignment.topCenter,
                        end: Alignment.bottomCenter,
                        colors: [
                          Colors.purple,
                          Colors.transparent,
                          Colors.transparent,
                          Colors.purple
                        ],
                        stops: [0.0, 0.05, 0.9, 1.0],
                      ).createShader(rect);
                    },
                    blendMode: BlendMode.dstOut,
                    child: ListView.builder(
                      shrinkWrap: true,
                      itemCount: options.length,
                      itemBuilder: (_, index) {
                        final entry = options[index];
                        return CheckboxListTile(
                          visualDensity: VisualDensity.compact,
                          controlAffinity: ListTileControlAffinity.leading,
                          activeColor: Preferences.getTheme()
                              ? primaryLightColor
                              : primaryColor,
                          title: Text(entry.value),
                          value: localFilterEmployees.contains(entry.key),
                          onChanged: (value) {
                            setState(() {
                              if (localFilterEmployees.contains(entry.key)) {
                                localFilterEmployees.remove(entry.key);
                              } else {
                                localFilterEmployees.add(entry.key);
                              }
                            });
                          },
                        );
                      },
                    ),
                  ),
          ),
          Container(
            decoration: BoxDecoration(
              border: Border(
                top: BorderSide(
                  color: Preferences.getTheme() ? lightGrayColor : borderColor,
                ),
              ),
            ),
            padding: const EdgeInsets.all(12),
            child: Row(
              children: [
                SizedBox(
                  width: MediaQuery.of(context).size.width * 0.3,
                  child: SecondaryButton(
                    onPressed: () {
                      _saleController.filterEmployee.clear();
                      _saleController.filterSales();
                      Navigator.pop(context);
                    },
                    text: 'reset'.tr,
                  ),
                ),
                const SizedBox(width: 8),
                Expanded(
                  child: PrimaryButton(
                    text: 'apply'.tr,
                    onPressed: () {
                      _saleController.setFilterEmployee(localFilterEmployees);
                      Navigator.pop(context);
                    },
                  ),
                )
              ],
            ),
          )
        ],
      ),
    );
  }
}

class SelectClientsBottomSheet extends StatefulWidget {
  const SelectClientsBottomSheet({Key? key}) : super(key: key);

  @override
  State<SelectClientsBottomSheet> createState() =>
      _SelectClientsBottomSheetState();
}

class _SelectClientsBottomSheetState extends State<SelectClientsBottomSheet> {
  List<String> localFilterClients = [];
  final SaleController _saleController = Get.find();

  @override
  void initState() {
    localFilterClients = [..._saleController.filterClients];
    super.initState();
  }

  @override
  Widget build(BuildContext context) {
    final ClientController clientController = Get.find();
    return SingleChildScrollView(
      child: Column(
        children: [
          Padding(
            padding: const EdgeInsets.all(20),
            child: Row(
              mainAxisAlignment: MainAxisAlignment.spaceBetween,
              children: [
                Text(
                  'clients'.tr,
                  style: h5(Theme.of(context).textTheme.bodyLarge!.color),
                ),
                GestureDetector(
                  onTap: () {
                    Navigator.pop(context);
                  },
                  child: const Icon(
                    Icons.close,
                    color: iconGrayColor,
                  ),
                ),
              ],
            ),
          ),
          SizedBox(
            height: MediaQuery.of(context).size.height * 0.4,
            child: ShaderMask(
              shaderCallback: (Rect rect) {
                return const LinearGradient(
                  begin: Alignment.topCenter,
                  end: Alignment.bottomCenter,
                  colors: [
                    Colors.purple,
                    Colors.transparent,
                    Colors.transparent,
                    Colors.purple
                  ],
                  stops: [
                    0.0,
                    0.05,
                    0.9,
                    1.0
                  ],
                ).createShader(rect);
              },
              blendMode: BlendMode.dstOut,
              child: ListView.builder(
                shrinkWrap: true,
                itemCount: clientController.clients.length,
                itemBuilder: (_, index) {
                  return CheckboxListTile(
                    visualDensity: VisualDensity.compact,
                    controlAffinity: ListTileControlAffinity.leading,
                    activeColor: Preferences.getTheme()
                        ? primaryLightColor
                        : primaryColor,
                    title: Text(
                      clientController.clients[index].name,
                    ),
                    value: localFilterClients
                        .contains(clientController.clients[index].id),
                    onChanged: (value) {
                      setState(
                            () {
                          if (localFilterClients
                              .contains(clientController.clients[index].id)) {
                            localFilterClients.remove(
                              clientController.clients[index].id,
                            );
                          } else {
                            localFilterClients
                                .add(clientController.clients[index].id);
                          }
                        },
                      );
                    },
                  );
                },
              ),
            ),
          ),
          Container(
            decoration: BoxDecoration(
              border: Border(
                top: BorderSide(
                  color: Preferences.getTheme() ? lightGrayColor : borderColor,
                ),
              ),
            ),
            padding: const EdgeInsets.all(12),
            child: Row(
              children: [
                SizedBox(
                  width: MediaQuery.of(context).size.width * 0.3,
                  child: SecondaryButton(
                    onPressed: () {
                      _saleController.filterClients.clear();
                      _saleController.filterSales();
                      Navigator.pop(context);
                    },
                    text: 'reset'.tr,
                  ),
                ),
                const SizedBox(width: 8),
                Expanded(
                  child: PrimaryButton(
                    text: 'apply'.tr,
                    onPressed: () {
                      _saleController.setFilterClients(localFilterClients);
                      Navigator.pop(context);
                    },
                  ),
                )
              ],
            ),
          )
        ],
      ),
    );
  }
}