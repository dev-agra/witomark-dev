import React from "react";

interface Props {
    status: string;
}

const InActiveQRLandingPage: React.FC<Props> = ({ status }) => {
    return (
        <div className="w-full bg-yellow-600 p-4">
            {status === "Archived" ? (
                <div>
                    <h1 className="text-xl font-bold mb-2">QR Archived</h1>
                    <p className="text-md">
                        The QR code you scanned has been archived by <br />
                        the brand and is no longer usable
                    </p>
                </div>
            ) : (
                <div>
                    <h1 className="text-xl font-bold mb-2">QR Expired</h1>
                    <p className="text-md">
                        The QR code you scanned is no longer valid and <br />
                        cannot be processed. QR codes mayh expire for <br />
                        security reasons or when the linked
                    </p>
                </div>
            )}
        </div>
    );
};

export default InActiveQRLandingPage;
