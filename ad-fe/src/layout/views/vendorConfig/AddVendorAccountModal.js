import { Dialog, DialogContent, DialogHeader, DialogTitle } from "../../../components/ui/dialog";
import { Input } from "../../../components/ui/input";
import { Formik } from "formik";
import * as Yup from "yup";
import { Toast } from "../../../helper/links/Link";
import { ApiAmazonVendorRefreshToken } from "../../../api-wrapper/ApiAdsConfig";
import { FiLink } from "react-icons/fi";
import { useTranslation } from "react-i18next";

const AddVendorAccountModal = ({ show, onHide, rowData, refreshGrid, onSuccessConnect }) => {
    const { t } = useTranslation();

    const validationSchema = Yup.object({
        vendorId: Yup.string().optional(),
        refreshToken: Yup.string().required(t("Refresh token is required")),
    });

    const handleSaveRefreshToken = async (values) => {
        try {
            const payload = {
                vendorConfigId: rowData?.vendorConfig?._id,
                profileId: rowData?.profileId,
                vendorId: values.vendorId || rowData?.vendorConfig?.vendorId,
                refreshToken: values.refreshToken,
                clientId: values.clientId || rowData?.vendorConfig?.vendorClientId,
                clientSecret: values.clientSecret || rowData?.vendorConfig?.vendorClientSecret,
            };
            const res = await ApiAmazonVendorRefreshToken(payload);
            if (res?.isSuccess) {
                Toast.success(res?.message ?? t("Vendor account connected successfully"));
                refreshGrid();
                onHide();
                if (onSuccessConnect) onSuccessConnect(rowData);
            } else {
                Toast.error(res?.message || t("Failed to save vendor refresh token"));
            }
        } catch {
            Toast.error(t("Something went wrong"));
        }
    };

    return (
        <Dialog open={show} onOpenChange={(isOpen) => { if (!isOpen) onHide(); }}>
            <DialogContent
                className="max-w-[540px] w-[95vw] p-8 rounded-[24px] bg-white text-slate-900 border border-slate-200/80 shadow-[0_20px_50px_rgba(0,0,0,0.1)] dark:bg-[#0c1222]/90 dark:backdrop-blur-[24px] dark:border-white/10 dark:shadow-[0_36px_100px_rgba(0,0,0,0.62)] overflow-hidden dark:text-white flex flex-col max-h-[90vh] [&>button]:border [&>button]:border-slate-200 dark:[&>button]:border-white/10 [&>button]:bg-slate-50 dark:[&>button]:bg-white/5 [&>button]:text-slate-500 dark:[&>button]:text-white/70 hover:[&>button]:text-slate-900 dark:hover:[&>button]:text-white [&>button]:rounded-full [&>button]:p-1.5 [&>button]:transition-all"
                onInteractOutside={(e) => e.preventDefault()}
                onEscapeKeyDown={(e) => e.preventDefault()}
            >
                {/* Circuit top glow line indicator */}
                <div
                    className="absolute top-0 left-0 right-0 h-[1.5px] pointer-events-none"
                    style={{
                        background: "linear-gradient(90deg, transparent 0%, #f59e0b 25%, #10b981 60%, #6366f1 80%, transparent 100%)",
                        opacity: 0.8
                    }}
                />

                <DialogHeader className="p-0 shrink-0 mb-6 text-left">
                    <DialogTitle className="w-full flex items-center gap-3">
                        <span className="bg-amber-500/10 border border-amber-500/20 text-amber-500 dark:text-amber-400 p-2.5 rounded-xl flex items-center justify-center flex-shrink-0">
                            <FiLink size={18} />
                        </span>
                        <div className="flex flex-col text-left">
                            <div className="text-lg font-bold text-slate-900 dark:text-white leading-tight">
                                {t("Link Vendor Central Account")}
                            </div>
                            <div className="text-xs text-slate-500 dark:text-white/50 font-medium mt-0.5">
                                {t("Connect your Amazon Vendor Central account using Login with Amazon (LWA) Refresh Token")}
                            </div>
                        </div>
                    </DialogTitle>
                </DialogHeader>

                <Formik
                    initialValues={{
                        vendorId: rowData?.vendorConfig?.vendorId || "",
                        refreshToken: rowData?.vendorConfig?.vendorRefreshToken || "",
                        clientId: rowData?.vendorConfig?.vendorClientId || "",
                        clientSecret: rowData?.vendorConfig?.vendorClientSecret || "",
                    }}
                    validationSchema={validationSchema}
                    onSubmit={async (values, { setSubmitting }) => {
                        try {
                            await handleSaveRefreshToken(values);
                        } finally {
                            setSubmitting(false);
                        }
                    }}
                >
                    {({
                        values,
                        errors,
                        touched,
                        handleChange,
                        handleSubmit,
                        isSubmitting,
                    }) => (
                        <>
                            {/* Scrollable inputs area */}
                            <div className="flex-1 overflow-y-auto px-1.5 pt-1 pb-2 flex flex-col gap-4">
                                <div className="flex flex-col gap-1.5">
                                    <label className="block text-[12.5px] font-semibold text-slate-700 dark:text-slate-300">
                                        {t("Vendor Code / Vendor ID")}
                                    </label>
                                    <Input
                                        type="text"
                                        name="vendorId"
                                        value={values.vendorId || ""}
                                        onChange={handleChange}
                                        placeholder={t("Enter Vendor Code / ID (optional)")}
                                        className="h-[40px] px-3.5 rounded-xl border border-slate-200 bg-slate-50 text-slate-900 dark:bg-white/5 dark:border-white/10 dark:text-white focus:ring-2 focus:ring-amber-500 transition-all"
                                    />
                                </div>

                                <div className="flex flex-col gap-1.5">
                                    <label className="block text-[12.5px] font-semibold text-slate-700 dark:text-slate-300">
                                        {t("Login with Amazon (LWA) Refresh Token")} <span className="text-red-500">*</span>
                                    </label>
                                    <Input
                                        type="text"
                                        name="refreshToken"
                                        value={values.refreshToken || ""}
                                        onChange={handleChange}
                                        placeholder={t("Enter Amazon Vendor Refresh Token")}
                                        className="h-[40px] px-3.5 rounded-xl border border-slate-200 bg-slate-50 text-slate-900 dark:bg-white/5 dark:border-white/10 dark:text-white focus:ring-2 focus:ring-amber-500 transition-all"
                                    />
                                    {touched.refreshToken && errors.refreshToken && (
                                        <span className="text-xs text-red-500">{errors.refreshToken}</span>
                                    )}
                                </div>
                            </div>

                            {/* Fixed footer placed outside overflow container */}
                            <div className="flex justify-end gap-3 mt-4 pt-4 border-t border-slate-100 dark:border-white/10 shrink-0">
                                <button
                                    type="button"
                                    disabled={isSubmitting}
                                    className="h-[40px] px-6 rounded-xl flex items-center justify-center font-bold text-xs uppercase tracking-wider transition-all duration-200 border border-slate-200 bg-white text-slate-600 hover:bg-slate-50 dark:border-white/10 dark:bg-white/5 dark:text-white/70 dark:hover:bg-white/10 dark:hover:text-white active:scale-[0.98]"
                                    onClick={onHide}
                                >
                                    {t("Cancel")}
                                </button>
                                <button
                                    type="submit"
                                    disabled={isSubmitting}
                                    className="auth-btn-primary h-[40px] px-6 flex items-center justify-center gap-1.5 !py-0 !leading-none active:scale-[0.98] disabled:opacity-50 disabled:cursor-not-allowed bg-amber-600 hover:bg-amber-500 text-white"
                                    style={{
                                        width: "auto",
                                        marginBottom: 0
                                    }}
                                    onClick={handleSubmit}
                                >
                                    {isSubmitting && <i className="fa fa-spinner fa-spin mr-1.5" />}
                                    {isSubmitting ? t("Connecting...") : t("Connect with LWA Token")}
                                </button>
                            </div>
                        </>
                    )}
                </Formik>
            </DialogContent>
        </Dialog>
    );
};

export default AddVendorAccountModal;
